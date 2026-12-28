/**
 * Tier 3 Galactic Economy: Taxation, Compulsory Upkeep, Role-Bound Resource Caps,
 * Unit Purchases, Local Uprising Militia, and PDB Posture Adjustments
 * (`docs/RULES_SPEC_T3.md` §2).
 */

import { compareOrdinal } from "../../core/canonical.js";
import type {
  EntityId,
  EnvironId,
  PdbLevel,
  PlanetId,
  Role,
  UnitId,
  UnitTemplateId,
} from "../../core/ids.js";
import {
  computePlanetTaxation,
  DEFAULT_LEVEL2_PDB_UPKEEP_COST as QUERIES_DEFAULT_LEVEL2_PDB_UPKEEP_COST,
  HEGEMONY_DEFAULT_RESOURCE_CAP,
  INSURGENT_DEFAULT_RESOURCE_CAP,
  resolveLevel2PdbUpkeepCost,
  validateUpkeepSelection,
} from "../queries/galactic-queries.js";
import { classifyMilitaryPresence, lookupPlanetControlCell } from "../tables/planet-control.js";
import { appendPresentationBeat, makePatch } from "./beats.js";
import {
  eliminateGalacticUnitWithReveal,
  type EliminatedUnitDisclosure,
  enforceGalacticCampRemovalForPlanets,
  recomputeGalacticPlanetsControl,
} from "./events.js";
import { interruptHqRelocationOnHegemonyEntry, recordHqSelfDisclosure } from "./hq-fixed.js";
import type {
  AdjustPdbPostureAction,
  DeclareTaxationAction,
  GalacticPlanetState,
  GalacticState,
  GalacticStepResult,
  GalacticUnitState,
  GalacticValidationResult,
  PayUpkeepAction,
  PurchaseUnitsAction,
} from "./types.js";

export const HEGEMONY_RESOURCE_CAP = HEGEMONY_DEFAULT_RESOURCE_CAP;
export const INSURGENT_RESOURCE_CAP = INSURGENT_DEFAULT_RESOURCE_CAP;
export const DEFAULT_LEVEL2_PDB_UPKEEP_COST = QUERIES_DEFAULT_LEVEL2_PDB_UPKEEP_COST;
export const DEFAULT_PDB_UPGRADE_RESOURCE_COST = 4;

/**
 * Shared predicate for whether a planet has a Hegemony Level 2 PDB subject to upkeep.
 */
export function isPlanetEligibleForHegemonyPdbUpkeep(planet: GalacticPlanetState): boolean {
  return (
    planet.politicalState === "active" &&
    planet.actualController === "hegemony" &&
    planet.pdbLevel === 2 &&
    planet.pdbUpkeepCost > 0
  );
}

/**
 * Resolves the scheduled tax slot for a given Game Turn (>= 2) across the active provinces.
 */
export function getScheduledTaxSlotForTurn(state: GalacticState): number | null {
  if (state.turn <= 1) {
    return null;
  }
  const slots = Array.from(
    new Set(Object.values(state.provinces).map((p) => p.taxScheduleSlot)),
  ).sort((a, b) => a - b);
  if (slots.length === 0) {
    return null;
  }
  const index = (state.turn - 2) % slots.length;
  return slots[index] ?? null;
}

/**
 * Enforces role-bound resource caps (`Hegemony: 99`, `Insurgent: 199` by default)
 * on every accrual.
 */
export function clampRoleResources(state: GalacticState, role: Role, amount: number): number {
  const cap =
    state.resourceCaps[role] ??
    (role === "hegemony" ? HEGEMONY_RESOURCE_CAP : INSURGENT_RESOURCE_CAP);
  return Math.max(0, Math.min(cap, Math.floor(amount)));
}

export function isCentralGovernmentSeatLost(state: GalacticState): boolean {
  const seats = Object.values(state.planets).filter((p) => p.isCentralGovernmentSeat);
  if (seats.length === 0) {
    return false;
  }
  return seats.some(
    (seat) => seat.politicalState === "destroyed" || seat.actualController !== "hegemony",
  );
}

export function isProvincialCapitalLost(state: GalacticState, provinceId: EntityId): boolean {
  const province = Object.hasOwn(state.provinces, provinceId)
    ? state.provinces[provinceId]
    : undefined;
  if (province === undefined) {
    return true;
  }
  if (province.capitalLost) {
    return true;
  }
  const capital = Object.hasOwn(state.planets, province.capitalPlanetId)
    ? state.planets[province.capitalPlanetId]
    : undefined;
  if (capital === undefined) {
    return true;
  }
  return capital.politicalState === "destroyed" || capital.actualController !== "hegemony";
}

// --- 2.1 Scheduled Single-Province Taxation (`galactic.declareTaxation`) ---

/** Whether any province can legally be taxed this turn; without one, taxation must be skipped. */
export function hasTaxableScheduledProvince(state: GalacticState): boolean {
  if (state.turn <= 1) {
    return false;
  }
  const scheduledSlot = getScheduledTaxSlotForTurn(state);
  return Object.values(state.provinces).some(
    (p) =>
      (scheduledSlot === null || p.taxScheduleSlot === scheduledSlot) &&
      !isProvincialCapitalLost(state, p.id),
  );
}

export function validateDeclareTaxation(
  state: GalacticState,
  action: DeclareTaxationAction,
): GalacticValidationResult {
  if (state.stage !== "resource_administration") {
    return {
      valid: false,
      reason: `Taxation may only be declared during the resource_administration stage (current stage: "${state.stage}").`,
    };
  }
  if (state.resourceAdminSubStage !== "taxation") {
    return {
      valid: false,
      reason: `Taxation is only valid during the taxation sub-stage (current sub-stage: "${state.resourceAdminSubStage}").`,
    };
  }
  if (state.turn <= 1) {
    return { valid: false, reason: "Taxation is excluded on Game Turn 1." };
  }
  const province = Object.hasOwn(state.provinces, action.provinceId)
    ? state.provinces[action.provinceId]
    : undefined;
  if (province === undefined) {
    return { valid: false, reason: `Unknown province "${action.provinceId}".` };
  }
  if (Object.values(state.provinces).some((p) => p.lastTaxedTurn === state.turn)) {
    return {
      valid: false,
      reason: `Single-province taxation has already been resolved on Turn ${state.turn}.`,
    };
  }
  const scheduledSlot = getScheduledTaxSlotForTurn(state);
  if (scheduledSlot !== null && province.taxScheduleSlot !== scheduledSlot) {
    return {
      valid: false,
      reason: `Province "${action.provinceId}" (slot ${province.taxScheduleSlot}) is not scheduled for taxation on Turn ${state.turn} (expected slot ${scheduledSlot}).`,
    };
  }
  if (isProvincialCapitalLost(state, action.provinceId)) {
    return {
      valid: false,
      reason: `Province "${action.provinceId}" cannot be taxed while its Provincial Capital is lost.`,
    };
  }
  return { valid: true };
}

export function applyDeclareTaxation(
  state: GalacticState,
  action: DeclareTaxationAction,
): GalacticStepResult {
  const validation = validateDeclareTaxation(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  const seatLost = isCentralGovernmentSeatLost(state);
  const provincePlanets = Object.keys(state.planets)
    .sort(compareOrdinal)
    .map((pid) => state.planets[pid]!)
    .filter((p) => p.provinceId === action.provinceId);

  let totalTaxCollected = 0;
  const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
  const touchedPlanetIds: PlanetId[] = [];

  for (const planet of provincePlanets) {
    const rate = action.ratesByPlanetId[planet.id] ?? "reduced";
    const row = computePlanetTaxation(
      {
        planetId: planet.id,
        taxValue: planet.taxValue,
        loyalty: planet.loyalty,
        controlState: planet.controlState,
        isDestroyed: planet.politicalState === "destroyed",
      },
      rate,
      seatLost,
    );

    if (!row.taxable) {
      continue;
    }

    totalTaxCollected += row.collectedTax;
    if (row.loyaltyAfter !== planet.loyalty) {
      updatedPlanets[planet.id] = {
        ...planet,
        loyalty: row.loyaltyAfter,
      };
      touchedPlanetIds.push(planet.id);
    }
  }

  const nextHegemonyResources = clampRoleResources(
    state,
    "hegemony",
    state.resources.hegemony + totalTaxCollected,
  );

  const province = state.provinces[action.provinceId]!;
  const baseNextState: GalacticState = {
    ...state,
    planets: updatedPlanets,
    provinces: {
      ...state.provinces,
      [action.provinceId]: {
        ...province,
        lastTaxedTurn: state.turn,
      },
    },
    resources: {
      ...state.resources,
      hegemony: nextHegemonyResources,
    },
    resourceAdminSubStage: "upkeep",
  };
  const nextState =
    touchedPlanetIds.length > 0
      ? enforceGalacticCampRemovalForPlanets(baseNextState, touchedPlanetIds)
      : baseNextState;

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.taxation_resolved",
    actorRole: "hegemony",
    procedureRoot: "galactic.resource_administration",
    summary: seatLost
      ? `Taxation in province "${province.name}" yielded 0 resources (Central Government Seat lost).`
      : `Taxation in province "${province.name}" collected ${totalTaxCollected} resources (treasury: ${nextHegemonyResources}).`,
    detail: {
      provinceId: action.provinceId,
      centralSeatLost: seatLost,
      totalTaxCollected,
      resultingHegemonyResources: nextHegemonyResources,
    },
    patches:
      touchedPlanetIds.length > 0 ? [makePatch("planet_loyalty_shifted", touchedPlanetIds)] : [],
  });

  return { state: withBeat, beats: [beat] };
}

// --- 2.2 Compulsory Upkeep (`galactic.payUpkeep`) ---

export function validatePayUpkeep(
  state: GalacticState,
  action: PayUpkeepAction,
): GalacticValidationResult {
  if (state.stage !== "resource_administration") {
    return {
      valid: false,
      reason: `Compulsory upkeep may only be paid during the resource_administration stage (current stage: "${state.stage}").`,
    };
  }
  if (state.upkeepCompletedThisTurn) {
    return {
      valid: false,
      reason: `Compulsory upkeep has already been completed on Turn ${state.turn}.`,
    };
  }
  if (state.resourceAdminSubStage !== "upkeep") {
    return {
      valid: false,
      reason: `Compulsory upkeep is only valid during the upkeep sub-stage (current sub-stage: "${state.resourceAdminSubStage}").`,
    };
  }

  const selection = validateUpkeepSelection({
    paidUnitIds: action.paidUnitIds,
    paidPdbPlanetIds: action.paidPdbPlanetIds,
    availableResources: state.resources.hegemony,
    unitUpkeepCost: (unitId) => {
      const unit = Object.hasOwn(state.units, unitId) ? state.units[unitId] : undefined;
      if (unit === undefined || unit.role !== "hegemony" || unit.status !== "on_map") {
        return undefined;
      }
      return Object.hasOwn(state.unitTemplates, unit.templateId)
        ? state.unitTemplates[unit.templateId]!.upkeepCost
        : 0;
    },
    pdbUpkeepCost: (planetId) => {
      const planet = Object.hasOwn(state.planets, planetId) ? state.planets[planetId] : undefined;
      return planet !== undefined && isPlanetEligibleForHegemonyPdbUpkeep(planet)
        ? planet.pdbUpkeepCost
        : undefined;
    },
  });
  return selection.valid ? { valid: true } : selection;
}

export function applyPayUpkeep(
  state: GalacticState,
  action: PayUpkeepAction,
): GalacticStepResult {
  const validation = validatePayUpkeep(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  const paidUnitSet = new Set<UnitId>(action.paidUnitIds);
  const paidPdbSet = new Set<PlanetId>(action.paidPdbPlanetIds);

  let spent = 0;
  const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
  const updatedPool: Record<UnitTemplateId, number> = { ...state.unitPool };
  const downgradedUnitIds: UnitId[] = [];
  const removedUnitIds: UnitId[] = [];
  const removedUnitDisclosures: EliminatedUnitDisclosure[] = [];

  for (const uid of Object.keys(state.units).sort(compareOrdinal)) {
    const unit = state.units[uid]!;
    // Insurgent is strictly exempt from military upkeep.
    if (unit.role !== "hegemony" || unit.status !== "on_map") {
      continue;
    }
    const tpl = state.unitTemplates[unit.templateId];
    if (tpl === undefined || tpl.upkeepCost <= 0) {
      continue;
    }

    if (paidUnitSet.has(unit.id)) {
      spent += tpl.upkeepCost;
      continue;
    }

    // Unpaid unit: elites with `replace_or_remove` downgrade to an available veteran
    // from the force pool first, and are permanently removed only when the pool is empty.
    const replacementId = tpl.replacementUnitId;
    const poolAvailable =
      replacementId !== undefined && Object.hasOwn(updatedPool, replacementId)
        ? updatedPool[replacementId]!
        : 0;

    if (
      tpl.unpaidUpkeepBehavior === "replace_or_remove" &&
      replacementId !== undefined &&
      poolAvailable > 0
    ) {
      updatedPool[replacementId] = poolAvailable - 1;
      updatedPool[unit.templateId] =
        (Object.hasOwn(updatedPool, unit.templateId) ? updatedPool[unit.templateId]! : 0) + 1;
      updatedUnits[unit.id] = {
        ...unit,
        templateId: replacementId,
      };
      downgradedUnitIds.push(unit.id);
    } else {
      const eliminated = eliminateGalacticUnitWithReveal(state, unit);
      updatedUnits[unit.id] = eliminated.unit;
      removedUnitIds.push(unit.id);
      removedUnitDisclosures.push(eliminated.disclosure);
    }
  }

  const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
  const droppedPdbPlanetIds: PlanetId[] = [];
  const removedFromPlanetIds = new Set<PlanetId>();
  for (const uid of removedUnitIds) {
    const pid = state.units[uid]?.planetId;
    if (pid !== null && pid !== undefined) {
      removedFromPlanetIds.add(pid);
    }
  }

  for (const pid of Object.keys(state.planets).sort(compareOrdinal)) {
    const planet = state.planets[pid]!;
    if (!isPlanetEligibleForHegemonyPdbUpkeep(planet)) {
      continue;
    }
    if (paidPdbSet.has(planet.id)) {
      spent += planet.pdbUpkeepCost;
      continue;
    }
    // Unpaid Level 2 PDB drops automatically to Level 1.
    updatedPlanets[planet.id] = {
      ...planet,
      pdbLevel: 1,
    };
    droppedPdbPlanetIds.push(planet.id);
  }

  const nextPlanets =
    removedFromPlanetIds.size > 0
      ? recomputeGalacticPlanetsControl(updatedPlanets, updatedUnits, state.ruleset, removedFromPlanetIds)
      : updatedPlanets;

  const nextResources = clampRoleResources(state, "hegemony", state.resources.hegemony - spent);

  const nextState: GalacticState = {
    ...state,
    units: updatedUnits,
    unitPool: updatedPool,
    planets: nextPlanets,
    resources: {
      ...state.resources,
      hegemony: nextResources,
    },
    upkeepCompletedThisTurn: true,
    purchaseCompletedByRole: { hegemony: false, insurgent: false },
    pdbPostureCompletedByRole: { hegemony: false, insurgent: false },
    activeRole: "hegemony",
    resourceAdminSubStage: "purchase",
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.upkeep_resolved",
    actorRole: "hegemony",
    procedureRoot: "galactic.resource_administration",
    summary: `Hegemony paid ${spent} upkeep (downgraded: ${downgradedUnitIds.length}, removed: ${removedUnitIds.length}, L2->L1 PDBs: ${droppedPdbPlanetIds.length}).`,
    detail: {
      spent,
      remainingResources: nextResources,
      downgradedUnitIds,
      removedUnitIds,
      removedUnits: removedUnitDisclosures,
      droppedPdbPlanetIds,
    },
  });

  return { state: withBeat, beats: [beat] };
}

// --- 2.3 Unit Purchases & Deployment (`galactic.purchaseUnits`) ---

export function validatePurchaseUnits(
  state: GalacticState,
  action: PurchaseUnitsAction,
): GalacticValidationResult {
  if (state.stage !== "resource_administration") {
    return {
      valid: false,
      reason: `Unit purchases may only be made during the resource_administration stage (current stage: "${state.stage}").`,
    };
  }
  if (!state.upkeepCompletedThisTurn) {
    return {
      valid: false,
      reason: "Compulsory upkeep must be completed strictly before discretionary unit purchases.",
    };
  }
  if (state.resourceAdminSubStage !== "purchase") {
    return {
      valid: false,
      reason: `Unit purchases are only valid during the purchase sub-stage (current sub-stage: "${state.resourceAdminSubStage}").`,
    };
  }
  if (state.purchaseCompletedByRole[action.role]) {
    return {
      valid: false,
      reason: `${action.role} has already completed unit purchases on Turn ${state.turn}.`,
    };
  }
  const expectedRole: Role = !state.purchaseCompletedByRole.hegemony ? "hegemony" : "insurgent";
  if (action.role !== expectedRole) {
    return {
      valid: false,
      reason: `Expected "${expectedRole}" to complete unit purchases before "${action.role}".`,
    };
  }

  if (
    action.role === "insurgent" &&
    state.hq.resourcePurchasesPermanentlyProhibited &&
    action.purchases.length > 0
  ) {
    return {
      valid: false,
      reason:
        "Permanent Tier 3 HQ destruction rule: Insurgent Resource Track unit purchases (including HQ-only elites) are permanently prohibited.",
    };
  }

  let totalCost = 0;
  const poolDelta = new Map<UnitTemplateId, number>();
  const environArrivals = new Map<EnvironId, number>();
  const existingByEnviron = new Map<EnvironId, number>();

  for (const item of action.purchases) {
    const tpl = Object.hasOwn(state.unitTemplates, item.unitTemplateId)
      ? state.unitTemplates[item.unitTemplateId]
      : undefined;
    if (tpl === undefined) {
      return { valid: false, reason: `Unknown unit template "${item.unitTemplateId}".` };
    }
    if (tpl.role !== action.role) {
      return {
        valid: false,
        reason: `Unit template "${item.unitTemplateId}" belongs to "${tpl.role}", not "${action.role}".`,
      };
    }

    // Require a permitted Resource Track recruitment source (handling HQ-only exception for Insurgent).
    const allowsResourceTrack = tpl.recruitmentSources.includes("resource_track");
    const allowsHqOnly = action.role === "insurgent" && tpl.recruitmentSources.includes("hq_only");
    if (!allowsResourceTrack && !allowsHqOnly) {
      return {
        valid: false,
        reason: `Unit template "${item.unitTemplateId}" cannot be purchased via the Resource Track (sources: ${tpl.recruitmentSources.join(", ")}).`,
      };
    }

    const planet = Object.hasOwn(state.planets, item.planetId)
      ? state.planets[item.planetId]
      : undefined;
    const environ = Object.hasOwn(state.environs, item.environId)
      ? state.environs[item.environId]
      : undefined;
    if (planet === undefined || planet.politicalState === "destroyed") {
      return { valid: false, reason: `Planet "${item.planetId}" is invalid or destroyed.` };
    }
    if (environ === undefined || environ.planetId !== planet.id || environ.devastated) {
      return { valid: false, reason: `Environ "${item.environId}" is invalid or devastated.` };
    }

    if (environ.size !== undefined) {
      let existing = existingByEnviron.get(item.environId);
      if (existing === undefined) {
        existing = 0;
        for (const u of Object.values(state.units)) {
          if (u.status === "on_map" && u.role === action.role && u.environId === item.environId) {
            existing += 1;
          }
        }
        existingByEnviron.set(item.environId, existing);
      }
      const arrivals = (environArrivals.get(item.environId) ?? 0) + 1;
      if (existing + arrivals > environ.size) {
        return {
          valid: false,
          reason: `Purchase deployment exceeds environ "${item.environId}" stacking capacity (${existing + arrivals} > ${environ.size}).`,
        };
      }
      environArrivals.set(item.environId, arrivals);
    }

    // Force-pool inventory exhaustion check (prototype-safe Map accumulator + Object.hasOwn)
    const used = (poolDelta.get(item.unitTemplateId) ?? 0) + 1;
    const available = Object.hasOwn(state.unitPool, item.unitTemplateId)
      ? state.unitPool[item.unitTemplateId]!
      : 0;
    if (used > available) {
      return {
        valid: false,
        reason: `Force pool exhausted for unit template "${item.unitTemplateId}".`,
      };
    }
    poolDelta.set(item.unitTemplateId, used);

    // Capital-dependent deployment for Hegemony (unless Turn 1 purchase exception explicitly applies)
    if (action.role === "hegemony") {
      const turn1Exception = state.turn === 1 && Boolean(item.useTurn1Exception);
      if (!turn1Exception && isProvincialCapitalLost(state, planet.provinceId)) {
        return {
          valid: false,
          reason: `Cannot deploy Hegemony purchases in province "${planet.provinceId}" while its Provincial Capital is lost.`,
        };
      }
    }

    // Insurgent urban/wild restriction applies strictly to the purchased unit's recruitmentCategory
    // (NOT the deployment environ's terrain).
    if (action.role === "insurgent" && item.recruitmentCategoryDeclared !== undefined) {
      if (
        tpl.recruitmentCategory !== "any" &&
        tpl.recruitmentCategory !== item.recruitmentCategoryDeclared
      ) {
        return {
          valid: false,
          reason: `Insurgent purchase restriction: unit "${tpl.id}" has recruitmentCategory "${tpl.recruitmentCategory}", not "${item.recruitmentCategoryDeclared}".`,
        };
      }
    }

    // HQ-only elites must deploy at HQ
    if (
      action.role === "insurgent" &&
      tpl.recruitmentSources.includes("hq_only") &&
      !tpl.recruitmentSources.includes("resource_track") &&
      item.environId !== state.hq.locationEnvironId
    ) {
      return {
        valid: false,
        reason: `HQ-only unit "${tpl.id}" must deploy at the Insurgent HQ environ.`,
      };
    }

    totalCost += tpl.resourceCost;
  }

  if (totalCost > state.resources[action.role]) {
    return {
      valid: false,
      reason: `Purchase cost (${totalCost}) exceeds available ${action.role} resources (${state.resources[action.role]}).`,
    };
  }

  return { valid: true };
}

export function applyPurchaseUnits(
  state: GalacticState,
  action: PurchaseUnitsAction,
): GalacticStepResult {
  const validation = validatePurchaseUnits(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  let totalCost = 0;
  let nextUnitSeq = state.nextUnitSeq;
  const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
  const updatedPool: Record<UnitTemplateId, number> = { ...state.unitPool };
  const deployedUnitIds: UnitId[] = [];
  let deployedAtHq = false;

  for (const item of action.purchases) {
    const tpl = state.unitTemplates[item.unitTemplateId]!;
    const planet = state.planets[item.planetId]!;
    totalCost += tpl.resourceCost;
    const currentPool = Object.hasOwn(updatedPool, item.unitTemplateId)
      ? updatedPool[item.unitTemplateId]!
      : 0;
    updatedPool[item.unitTemplateId] = currentPool - 1;

    const unitId = `gal-unit-${nextUnitSeq}`;
    nextUnitSeq += 1;

    updatedUnits[unitId] = {
      id: unitId,
      templateId: item.unitTemplateId,
      role: action.role,
      provinceId: planet.provinceId,
      planetId: planet.id,
      environId: item.environId,
      status: "on_map",
      revealed: false,
    };
    deployedUnitIds.push(unitId);

    if (
      action.role === "insurgent" &&
      state.hq.locationEnvironId !== null &&
      item.environId === state.hq.locationEnvironId
    ) {
      deployedAtHq = true;
    }
  }

  const nextPurchaseCompleted: Readonly<Record<Role, boolean>> = {
    ...state.purchaseCompletedByRole,
    [action.role]: true,
  };
  const bothRolesPurchased = nextPurchaseCompleted.hegemony && nextPurchaseCompleted.insurgent;

  const deployedPlanetIds = new Set(action.purchases.map((item) => item.planetId));
  const nextPlanets =
    deployedPlanetIds.size > 0
      ? recomputeGalacticPlanetsControl(state.planets, updatedUnits, state.ruleset, deployedPlanetIds)
      : state.planets;

  const baseNextState: GalacticState = {
    ...state,
    planets: nextPlanets,
    units: updatedUnits,
    unitPool: updatedPool,
    nextUnitSeq,
    resources: {
      ...state.resources,
      [action.role]: clampRoleResources(state, action.role, state.resources[action.role] - totalCost),
    },
    purchaseCompletedByRole: nextPurchaseCompleted,
    resourceAdminSubStage: bothRolesPurchased ? "pdb_posture" : "purchase",
    activeRole: bothRolesPurchased
      ? "hegemony"
      : nextPurchaseCompleted.hegemony
        ? "insurgent"
        : "hegemony",
  };
  let nextState: GalacticState =
    action.role === "hegemony" && action.purchases.length > 0
      ? interruptHqRelocationOnHegemonyEntry(
          baseNextState,
          action.purchases.map((p) => p.environId),
        )
      : baseNextState;

  const beats = [];
  const purchaseBeatResult = appendPresentationBeat(nextState, {
    kind: "galactic.units_purchased",
    actorRole: action.role,
    procedureRoot: "galactic.resource_administration",
    summary: `${action.role} purchased ${deployedUnitIds.length} unit(s) for ${totalCost} resources.`,
    detail: {
      role: action.role,
      totalCost,
      deployedUnitIds,
    },
    patches: deployedUnitIds.length > 0 ? [makePatch("units_deployed", deployedUnitIds)] : [],
  });
  nextState = purchaseBeatResult.state;
  beats.push(purchaseBeatResult.beat);

  // Self-disclosure rule: deploying resource-track units at HQ reveals HQ.
  if (deployedAtHq && state.hq.mode === "fixed_baseline") {
    const disclosure = recordHqSelfDisclosure(nextState, "resource_track_deploy");
    nextState = disclosure.state;
    beats.push(...disclosure.beats);
  }

  return { state: nextState, beats };
}

/**
 * Local uprising militia recruitment:
 * Always preserved even after permanent Tier 3 HQ destruction.
 * Grants immediate local militia plus Galactic resource credit (respecting secret exemptions and 199 cap).
 */
export function applyLocalUprisingMilitia(
  state: GalacticState,
  params: {
    readonly planetId: PlanetId;
    readonly environId: EnvironId;
    readonly militiaTemplateId: UnitTemplateId;
    readonly militiaCount: number;
    readonly galacticResourceCredit: number;
  },
): GalacticStepResult {
  const militiaTpl = Object.hasOwn(state.unitTemplates, params.militiaTemplateId)
    ? state.unitTemplates[params.militiaTemplateId]
    : undefined;
  if (
    militiaTpl === undefined ||
    militiaTpl.role !== "insurgent" ||
    !militiaTpl.recruitmentSources.includes("uprising")
  ) {
    throw new Error(
      `Unit template "${params.militiaTemplateId}" is not an Insurgent uprising militia template.`,
    );
  }
  const planet = Object.hasOwn(state.planets, params.planetId)
    ? state.planets[params.planetId]
    : undefined;
  const environ = Object.hasOwn(state.environs, params.environId)
    ? state.environs[params.environId]
    : undefined;
  if (planet === undefined || planet.politicalState === "destroyed") {
    throw new Error(`Cannot spawn uprising militia on invalid/destroyed planet "${params.planetId}".`);
  }
  if (environ === undefined || environ.planetId !== planet.id || environ.devastated) {
    throw new Error(`Cannot spawn uprising militia in invalid/devastated environ "${params.environId}".`);
  }

  const availablePool = Object.hasOwn(state.unitPool, params.militiaTemplateId)
    ? state.unitPool[params.militiaTemplateId]!
    : 0;
  const spawnCount = Math.min(Math.max(0, params.militiaCount), availablePool);
  let nextUnitSeq = state.nextUnitSeq;
  const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
  const spawnedIds: UnitId[] = [];

  for (let i = 0; i < spawnCount; i += 1) {
    const unitId = `gal-unit-${nextUnitSeq}`;
    nextUnitSeq += 1;
    let isWithheld = false;
    if (environ.size !== undefined) {
      let onMapFriendlyCount = 0;
      for (const u of Object.values(updatedUnits)) {
        if (u.status === "on_map" && u.role === "insurgent" && u.environId === environ.id) {
          onMapFriendlyCount += 1;
        }
      }
      isWithheld = onMapFriendlyCount >= environ.size;
    }
    updatedUnits[unitId] = {
      id: unitId,
      templateId: params.militiaTemplateId,
      role: "insurgent",
      provinceId: isWithheld ? null : planet.provinceId,
      planetId: isWithheld ? null : planet.id,
      environId: isWithheld ? null : environ.id,
      originEnvironId: environ.id,
      status: isWithheld ? "withheld" : "on_map",
      revealed: true,
    };
    spawnedIds.push(unitId);
  }

  const secret = Object.hasOwn(state.planetarySecrets, planet.id)
    ? state.planetarySecrets[planet.id]
    : undefined;
  const secretExemptsCredit =
    secret !== undefined && !secret.permanentlyRemoved && secret.rebellionResourceExempt;
  const appliedCredit = secretExemptsCredit ? 0 : Math.max(0, params.galacticResourceCredit);
  const nextInsurgentResources = clampRoleResources(
    state,
    "insurgent",
    state.resources.insurgent + appliedCredit,
  );

  const nextPlanets = recomputeGalacticPlanetsControl(
    state.planets,
    updatedUnits,
    state.ruleset,
    [planet.id],
  );

  const nextState: GalacticState = {
    ...state,
    planets: nextPlanets,
    units: updatedUnits,
    unitPool: {
      ...state.unitPool,
      [params.militiaTemplateId]: availablePool - spawnCount,
    },
    nextUnitSeq,
    resources: {
      ...state.resources,
      insurgent: nextInsurgentResources,
    },
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.local_uprising_militia",
    actorRole: "insurgent",
    procedureRoot: "galactic.rebellion",
    summary: `Local uprising on "${planet.id}" spawned ${spawnCount} militia and credited ${appliedCredit} Insurgent resources.`,
    detail: {
      planetId: planet.id,
      environId: environ.id,
      spawnedIds,
      appliedCredit,
      secretExemptsCredit,
    },
  });

  return { state: withBeat, beats: [beat] };
}

// --- 2.4 PDB Posture Adjustments (`galactic.adjustPdbPosture`) ---

export function getAuthoritativePdbAdjustmentCost(
  adjustmentAction: AdjustPdbPostureAction["adjustments"][number]["action"],
): number {
  return adjustmentAction === "upgrade_level" ? DEFAULT_PDB_UPGRADE_RESOURCE_COST : 0;
}

/**
 * Whether PDB authority follows from public facts alone: planet control, or the Insurgent
 * odd-turn (Note 2) repair. Any other legal adjustment relies on the hidden HQ location.
 */
function hasPublicPdbAuthority(
  state: GalacticState,
  role: Role,
  planet: GalacticPlanetState,
  adjustmentAction: AdjustPdbPostureAction["adjustments"][number]["action"],
): boolean {
  if (planet.actualController === role) {
    return true;
  }
  if (role !== "insurgent" || adjustmentAction !== "restore_down" || state.turn % 2 !== 1) {
    return false;
  }
  let hasHegemonyMil = false;
  let hasInsurgentMil = false;
  for (const unit of Object.values(state.units)) {
    if (unit.status !== "on_map" || unit.planetId !== planet.id) {
      continue;
    }
    if (unit.role === "hegemony") hasHegemonyMil = true;
    if (unit.role === "insurgent") hasInsurgentMil = true;
  }
  return lookupPlanetControlCell(
    planet.controlState,
    planet.pdbStatus,
    classifyMilitaryPresence(hasHegemonyMil, hasInsurgentMil),
    state.ruleset,
  ).note2InsurgentOddRepair;
}

const PDB_ADJUSTMENT_ACTIONS: ReadonlySet<string> = new Set<
  AdjustPdbPostureAction["adjustments"][number]["action"]
>(["upgrade_level", "restore_down", "set_up", "set_down"]);

export function validateAdjustPdbPosture(
  state: GalacticState,
  action: AdjustPdbPostureAction,
): GalacticValidationResult {
  if (state.stage !== "resource_administration") {
    return {
      valid: false,
      reason: `PDB posture adjustments may only be made during the resource_administration stage (current stage: "${state.stage}").`,
    };
  }
  if (!state.upkeepCompletedThisTurn) {
    return {
      valid: false,
      reason: "Compulsory upkeep must be completed strictly before PDB posture adjustments.",
    };
  }
  if (state.resourceAdminSubStage !== "pdb_posture") {
    return {
      valid: false,
      reason: `PDB posture adjustments are only valid during the pdb_posture sub-stage (current sub-stage: "${state.resourceAdminSubStage}").`,
    };
  }
  if (state.pdbPostureCompletedByRole[action.role]) {
    return {
      valid: false,
      reason: `${action.role} has already completed PDB posture adjustments on Turn ${state.turn}.`,
    };
  }
  const expectedRole: Role = !state.pdbPostureCompletedByRole.hegemony ? "hegemony" : "insurgent";
  if (action.role !== expectedRole) {
    return {
      valid: false,
      reason: `Expected "${expectedRole}" to complete PDB posture adjustments before "${action.role}".`,
    };
  }

  let totalCost = 0;
  const seenPlanets = new Set<PlanetId>();

  for (const adj of action.adjustments) {
    if (!PDB_ADJUSTMENT_ACTIONS.has(adj.action)) {
      return { valid: false, reason: "Unknown PDB posture adjustment action." };
    }
    if (seenPlanets.has(adj.planetId)) {
      return {
        valid: false,
        reason: `Duplicate PDB posture adjustment for planet "${adj.planetId}" in a single batch.`,
      };
    }
    seenPlanets.add(adj.planetId);

    const planet = Object.hasOwn(state.planets, adj.planetId)
      ? state.planets[adj.planetId]
      : undefined;
    if (planet === undefined || planet.politicalState === "destroyed") {
      return { valid: false, reason: `Planet "${adj.planetId}" is invalid or destroyed.` };
    }

    // Enforce acting role authority over the target planet (with Insurgent HQ and Note 2 odd-turn repair exceptions).
    // The HQ exception covers only building up or repairing the PDB of a surviving HQ.
    const isInsurgentHqPlanet =
      action.role === "insurgent" &&
      state.hq.mode !== "disabled" &&
      !state.hq.destroyed &&
      state.hq.locationPlanetId === adj.planetId &&
      (adj.action === "upgrade_level" || adj.action === "restore_down");
    if (!hasPublicPdbAuthority(state, action.role, planet, adj.action) && !isInsurgentHqPlanet) {
      return {
        valid: false,
        reason: `${action.role} does not control planet "${adj.planetId}" and cannot adjust its PDB posture.`,
      };
    }

    // Provincial Capital loss locks PDB posture changes in that province for Hegemony.
    if (action.role === "hegemony" && isProvincialCapitalLost(state, planet.provinceId)) {
      return {
        valid: false,
        reason: `PDB posture changes are locked in province "${planet.provinceId}" while its Provincial Capital is lost.`,
      };
    }
    if (adj.action === "upgrade_level" && planet.pdbLevel >= 2) {
      return { valid: false, reason: `Planet "${adj.planetId}" PDB is already at max level 2.` };
    }
    if (adj.action === "restore_down" && planet.pdbStatus !== "down") {
      return { valid: false, reason: `Planet "${adj.planetId}" PDB is not currently down.` };
    }

    const authoritativeCost = getAuthoritativePdbAdjustmentCost(adj.action);
    if (adj.resourceCost !== undefined && adj.resourceCost < authoritativeCost) {
      return {
        valid: false,
        reason: `Submitted PDB adjustment cost (${adj.resourceCost}) is below authoritative cost (${authoritativeCost}).`,
      };
    }
    totalCost += authoritativeCost;
  }

  if (totalCost > state.resources[action.role]) {
    return {
      valid: false,
      reason: `PDB adjustment cost (${totalCost}) exceeds available ${action.role} resources (${state.resources[action.role]}).`,
    };
  }

  return { valid: true };
}

export function applyAdjustPdbPosture(
  state: GalacticState,
  action: AdjustPdbPostureAction,
): GalacticStepResult {
  const validation = validateAdjustPdbPosture(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  let totalCost = 0;
  const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
  let upgradedHqPdb = false;
  let restoredDownHqPdb = false;
  // The shared beat lists only adjustments that cannot give away a hidden HQ location.
  const publicPlanetIds: PlanetId[] = [];
  let publicCost = 0;

  for (const adj of action.adjustments) {
    const planet = updatedPlanets[adj.planetId]!;
    const cost = getAuthoritativePdbAdjustmentCost(adj.action);
    totalCost += cost;
    if (
      hasPublicPdbAuthority(state, action.role, state.planets[adj.planetId]!, adj.action) ||
      state.hq.revealed ||
      (adj.action === "upgrade_level" && state.hq.mode === "fixed_baseline")
    ) {
      publicPlanetIds.push(adj.planetId);
      publicCost += cost;
    }

    if (adj.action === "upgrade_level") {
      const nextLevel = Math.min(2, planet.pdbLevel + 1) as PdbLevel;
      updatedPlanets[adj.planetId] = {
        ...planet,
        pdbLevel: nextLevel,
        pdbStatus: "up",
        ...(nextLevel === 2
          ? { pdbUpkeepCost: resolveLevel2PdbUpkeepCost(planet.pdbUpkeepCost) }
          : {}),
      };
      // Only `fixed_baseline` lists the PDB upgrade as an HQ self-disclosure trigger.
      if (
        action.role === "insurgent" &&
        state.hq.mode === "fixed_baseline" &&
        !state.hq.destroyed &&
        state.hq.locationPlanetId === adj.planetId
      ) {
        upgradedHqPdb = true;
      }
    } else if (adj.action === "restore_down") {
      updatedPlanets[adj.planetId] = {
        ...planet,
        pdbStatus: "up",
      };
      if (action.role === "insurgent" && state.hq.locationPlanetId === adj.planetId) {
        restoredDownHqPdb = true;
      }
    } else if (adj.action === "set_up") {
      updatedPlanets[adj.planetId] = { ...planet, pdbStatus: "up" };
    } else if (adj.action === "set_down") {
      updatedPlanets[adj.planetId] = { ...planet, pdbStatus: "down" };
    }
  }

  const nextPdbCompleted: Readonly<Record<Role, boolean>> = {
    ...state.pdbPostureCompletedByRole,
    [action.role]: true,
  };
  const bothRolesAdjusted = nextPdbCompleted.hegemony && nextPdbCompleted.insurgent;

  const recomputedPlanets =
    action.adjustments.length > 0
      ? recomputeGalacticPlanetsControl(
          updatedPlanets,
          state.units,
          state.ruleset,
          action.adjustments.map((a) => a.planetId),
        )
      : updatedPlanets;

  let nextState: GalacticState = {
    ...state,
    planets: recomputedPlanets,
    resources: {
      ...state.resources,
      [action.role]: clampRoleResources(state, action.role, state.resources[action.role] - totalCost),
    },
    pdbPostureCompletedByRole: nextPdbCompleted,
    resourceAdminSubStage: bothRolesAdjusted ? "done" : "pdb_posture",
    activeRole: bothRolesAdjusted
      ? "hegemony"
      : nextPdbCompleted.hegemony
        ? "insurgent"
        : "hegemony",
  };

  const beats = [];
  const beatRes = appendPresentationBeat(nextState, {
    kind: "galactic.pdb_posture_adjusted",
    actorRole: action.role,
    procedureRoot: "galactic.resource_administration",
    summary: `${action.role} adjusted ${publicPlanetIds.length} PDB posture(s).`,
    detail: {
      role: action.role,
      totalCost: publicCost,
      adjustedPlanetIds: publicPlanetIds,
    },
  });
  nextState = beatRes.state;
  beats.push(beatRes.beat);

  // Self-disclosure rules:
  // - Upgrading HQ PDB level using resource-track points -> reveals HQ.
  // - Restoring a down PDB at HQ -> does NOT reveal HQ.
  if (upgradedHqPdb) {
    const disclosure = recordHqSelfDisclosure(nextState, "pdb_level_upgrade");
    nextState = disclosure.state;
    beats.push(...disclosure.beats);
  } else if (restoredDownHqPdb) {
    const nonDisclosure = recordHqSelfDisclosure(nextState, "pdb_restore_down");
    nextState = nonDisclosure.state;
    beats.push(...nonDisclosure.beats);
  }

  return { state: nextState, beats };
}
