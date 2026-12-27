import type { PdbLevel, PlanetId, Role, UnitTemplateId } from "../../core/ids.js";
import type { ProvinceEconomyState, ProvinceState, ProvinceValidationError } from "./types.js";

export type ForcePointDeploymentSource = "hq_origin" | "non_hq_purchase" | "uprising_militia" | "off_map_reinforcement";

export interface PurchaseUnitsInput {
  readonly role: Role;
  readonly unitTemplateId: UnitTemplateId;
  readonly count: number;
  readonly unitForcePointCost: number;
  readonly deploymentSource: ForcePointDeploymentSource;
}

export interface PurchaseUnitsResult {
  readonly ok: true;
  readonly economy: ProvinceEconomyState;
  readonly totalCost: number;
}

/**
 * `province.purchaseUnits`:
 * - Enforces force-pool limits and available Force Points.
 * - Under Tier 2 permanent HQ destruction (`hq.hqOriginDeploymentsProhibited === true`),
 *   prohibits `hq_origin` FP deployments while preserving `non_hq_purchase` and `uprising_militia`.
 */
export function purchaseProvinceUnits(
  state: ProvinceState,
  input: PurchaseUnitsInput,
): PurchaseUnitsResult | ProvinceValidationError {
  if (!Number.isInteger(input.count) || input.count <= 0) {
    return {
      ok: false,
      code: "INVALID_COUNT",
      message: "Unit purchase count must be a positive integer.",
    };
  }
  if (
    input.role === "insurgent" &&
    input.deploymentSource === "hq_origin" &&
    (state.hq.destroyed || state.hq.hqOriginDeploymentsProhibited)
  ) {
    return {
      ok: false,
      code: "HQ_ORIGIN_DEPLOYMENT_PROHIBITED",
      message: "Hidden HQ has been permanently destroyed; HQ-origin Force Point deployments are prohibited.",
    };
  }

  const poolRemaining = state.economy.poolRemainingByTemplate[input.unitTemplateId] ?? 0;
  if (poolRemaining < input.count) {
    return {
      ok: false,
      code: "FORCE_POOL_EXHAUSTED",
      message: `Force pool for ${input.unitTemplateId} has only ${poolRemaining} unit(s) remaining.`,
    };
  }

  // Local uprising militia uses rebellion yield, not treasury FP; standard purchases debit FP
  const totalCost =
    input.deploymentSource === "uprising_militia" ? 0 : input.count * input.unitForcePointCost;
  const availableFp = state.economy.forcePointsByRole[input.role];
  if (availableFp < totalCost) {
    return {
      ok: false,
      code: "INSUFFICIENT_FORCE_POINTS",
      message: `${input.role} needs ${totalCost} FP, but has ${availableFp} FP.`,
    };
  }

  const nextEconomy: ProvinceEconomyState = Object.freeze({
    ...state.economy,
    forcePointsByRole: Object.freeze({
      ...state.economy.forcePointsByRole,
      [input.role]: availableFp - totalCost,
    }),
    poolRemainingByTemplate: Object.freeze({
      ...state.economy.poolRemainingByTemplate,
      [input.unitTemplateId]: poolRemaining - input.count,
    }),
  });

  return Object.freeze({
    ok: true,
    economy: nextEconomy,
    totalCost,
  });
}

export interface UpgradePdbInput {
  readonly role: Role;
  readonly planetId: PlanetId;
  readonly targetLevel: PdbLevel;
  readonly fpCost: number;
}

/**
 * `province.upgradePdb`:
 * Upgrades a planet's PDB level (0 -> 1 or 1 -> 2) using Province Force Points.
 */
export function upgradeProvincePdb(
  state: ProvinceState,
  input: UpgradePdbInput,
): { readonly ok: true; readonly state: ProvinceState; readonly costPaid: number } | ProvinceValidationError {
  const planet = state.planets[input.planetId];
  if (planet === undefined) {
    return { ok: false, code: "UNKNOWN_PLANET", message: `Unknown planet ${input.planetId}.` };
  }
  if (input.targetLevel <= planet.pdbLevel) {
    return {
      ok: false,
      code: "INVALID_PDB_UPGRADE_LEVEL",
      message: `Target PDB level (${input.targetLevel}) must exceed current level (${planet.pdbLevel}).`,
    };
  }
  const availableFp = state.economy.forcePointsByRole[input.role];
  if (availableFp < input.fpCost) {
    return {
      ok: false,
      code: "INSUFFICIENT_FORCE_POINTS",
      message: `PDB upgrade requires ${input.fpCost} FP, but ${input.role} has ${availableFp} FP.`,
    };
  }

  const nextState: ProvinceState = Object.freeze({
    ...state,
    planets: Object.freeze({
      ...state.planets,
      [input.planetId]: Object.freeze({
        ...planet,
        pdbLevel: input.targetLevel,
        pdbStatus: "up",
      }),
    }),
    economy: Object.freeze({
      ...state.economy,
      forcePointsByRole: Object.freeze({
        ...state.economy.forcePointsByRole,
        [input.role]: availableFp - input.fpCost,
      }),
    }),
  });

  return Object.freeze({ ok: true, state: nextState, costPaid: input.fpCost });
}

export interface DeployReinforcementInput {
  readonly reinforcementId: string;
  readonly role: Role;
  readonly targetPlanetId: PlanetId;
  readonly isCapitalRestricted?: boolean;
}

/**
 * `province.deployReinforcements`:
 * Deploys queued scenario/off-map reinforcements respecting capital restrictions and
 * force-pool / HQ destruction rules.
 */
export function deployProvinceReinforcement(
  state: ProvinceState,
  input: DeployReinforcementInput,
): { readonly ok: true; readonly economy: ProvinceEconomyState; readonly deployedCount: number } | ProvinceValidationError {
  const idx = state.economy.pendingOffMapReinforcements.findIndex(
    (r) => r.id === input.reinforcementId && r.role === input.role,
  );
  if (idx < 0) {
    return {
      ok: false,
      code: "UNKNOWN_REINFORCEMENT",
      message: `Reinforcement ${input.reinforcementId} not found for ${input.role}.`,
    };
  }
  const targetPlanet = state.planets[input.targetPlanetId];
  if (targetPlanet === undefined) {
    return { ok: false, code: "UNKNOWN_PLANET", message: `Unknown planet ${input.targetPlanetId}.` };
  }
  if (input.isCapitalRestricted && targetPlanet.isProvincialCapital) {
    return {
      ok: false,
      code: "CAPITAL_DEPLOYMENT_RESTRICTED",
      message: `Reinforcement ${input.reinforcementId} cannot deploy directly onto provincial capital ${input.targetPlanetId}.`,
    };
  }

  const reinf = state.economy.pendingOffMapReinforcements[idx]!;
  if (targetPlanet.systemId !== reinf.entrySystemId) {
    return {
      ok: false,
      code: "ENTRY_SYSTEM_MISMATCH",
      message: `Reinforcement ${input.reinforcementId} must enter via system ${reinf.entrySystemId}, not ${targetPlanet.systemId}.`,
    };
  }
  const poolRemaining = state.economy.poolRemainingByTemplate[reinf.unitTemplateId] ?? 0;
  if (poolRemaining < reinf.count) {
    return {
      ok: false,
      code: "FORCE_POOL_EXHAUSTED",
      message: `Force pool for ${reinf.unitTemplateId} has only ${poolRemaining} unit(s) remaining; cannot deploy ${reinf.count}.`,
    };
  }
  const remaining = [
    ...state.economy.pendingOffMapReinforcements.slice(0, idx),
    ...state.economy.pendingOffMapReinforcements.slice(idx + 1),
  ];

  return Object.freeze({
    ok: true,
    economy: Object.freeze({
      ...state.economy,
      poolRemainingByTemplate: Object.freeze({
        ...state.economy.poolRemainingByTemplate,
        [reinf.unitTemplateId]: poolRemaining - reinf.count,
      }),
      pendingOffMapReinforcements: Object.freeze(remaining),
    }),
    deployedCount: reinf.count,
  });
}

/**
 * Expires all unspent Province Force Points at end of Hegemony Player Turn
 * (no Galactic upkeep in Tier 2).
 */
export function expireUnspentForcePoints(
  economy: ProvinceEconomyState,
): {
  readonly economy: ProvinceEconomyState;
  readonly expiredByRole: Readonly<Record<Role, number>>;
} {
  const expiredByRole: Readonly<Record<Role, number>> = Object.freeze({
    insurgent: economy.forcePointsByRole.insurgent,
    hegemony: economy.forcePointsByRole.hegemony,
  });
  return Object.freeze({
    economy: Object.freeze({
      ...economy,
      forcePointsByRole: Object.freeze({ insurgent: 0, hegemony: 0 }),
    }),
    expiredByRole,
  });
}
