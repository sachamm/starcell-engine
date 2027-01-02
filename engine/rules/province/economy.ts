import type { RecurringFpSchedule, SpecialPurchaseCaps, SpecialPurchaseTag } from "../../core/campaign.js";
import { applyProvinceFpDelta } from "../queries/economy.js";
import type { UnitTemplateDef } from "../../core/campaign.js";
import type { EnvironId, PdbLevel, PlanetId, Role, UnitTemplateId } from "../../core/ids.js";
import { debitInsurgentPrivateBalance } from "../hq/relocatable.js";
import type { HqState } from "../hq/types.js";
import type { ProvinceEconomyState, ProvinceState, ProvinceValidationError } from "./types.js";

export type ForcePointDeploymentSource =
  | "hq_origin"
  | "non_hq_purchase"
  | "uprising_militia"
  | "off_map_reinforcement";

export interface PurchaseUnitsInput {
  readonly caps?: SpecialPurchaseCaps;
  readonly deployable?: boolean;
  readonly remainingEligibleHqSites?: number;
  readonly role: Role;
  readonly unitTemplateId: UnitTemplateId;
  readonly count: number;
  readonly unitForcePointCost: number;
  readonly deploymentSource: ForcePointDeploymentSource;
  /** Optional authoritative template definition (or catalog) to derive cost/role/militia eligibility on host. */
  readonly unitTemplate?: Pick<UnitTemplateDef, "id" | "role" | "category" | "forcePointCost" | "recruitmentCategory" | "unitClass" | "atrocityCapabilities" | "recruitmentSources">;
  readonly unitCatalog?: readonly Pick<UnitTemplateDef, "id" | "role" | "category" | "forcePointCost" | "recruitmentCategory" | "unitClass" | "atrocityCapabilities" | "recruitmentSources">[];
  /** Optional target environ/HQ flag so host authoritatively classifies HQ-origin deployments. */
  readonly targetEnvironId?: EnvironId;
  readonly deployAtHq?: boolean;
}

export interface PurchaseUnitsResult {
  readonly ok: true;
  readonly economy: ProvinceEconomyState;
  readonly hq: HqState;
  readonly state: ProvinceState;
  readonly totalCost: number;
  readonly resolvedSource: ForcePointDeploymentSource;
}

/**
 * R-P2-16: Single authoritative Force Point balance lookup.
 * Under `relocatable_extension`, Insurgent FP lives authoritatively on `hq.insurgentPrivateBalance`
 * (and is mirrored into `economy.forcePointsByRole.insurgent` on every mutation).
 */
export function getAuthoritativeForcePoints(state: ProvinceState, role: Role): number {
  if (role === "insurgent" && state.hq.mode === "relocatable_extension") {
    return state.hq.insurgentPrivateBalance;
  }
  return state.economy.forcePointsByRole[role];
}

/**
 * R-P2-16: Credits Province Force Points into the unified authoritative balance.
 */
export function creditProvinceForcePoints(
  state: ProvinceState,
  role: Role,
  amount: number,
  cap = role === "hegemony" ? 99 : 199,
): ProvinceState {
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new RangeError(`Force Point credit must be a non-negative safe integer, got ${amount}.`);
  }
  if (role === "insurgent") {
    const nextBalance = applyProvinceFpDelta(getAuthoritativeForcePoints(state, role), amount, cap);
    const nextHq = Object.freeze({ ...state.hq, insurgentPrivateBalance: nextBalance });
    return Object.freeze({
      ...state,
      hq: nextHq,
      economy: Object.freeze({
        ...state.economy,
        forcePointsByRole: Object.freeze({
          ...state.economy.forcePointsByRole,
          insurgent: nextBalance,
        }),
      }),
    });
  }
  return Object.freeze({
    ...state,
    economy: Object.freeze({
      ...state.economy,
      forcePointsByRole: Object.freeze({
        ...state.economy.forcePointsByRole,
        hegemony: applyProvinceFpDelta(state.economy.forcePointsByRole.hegemony, amount, cap),
      }),
    }),
  });
}

/**
 * R-P2-16: Debits Province Force Points from the unified authoritative balance,
 * keeping `hq.insurgentPrivateBalance` and `economy.forcePointsByRole.insurgent` in lockstep.
 */
export function debitProvinceForcePoints(
  state: ProvinceState,
  role: Role,
  amount: number,
): { readonly ok: true; readonly state: ProvinceState } | ProvinceValidationError {
  if (!Number.isSafeInteger(amount) || amount < 0) {
    return {
      ok: false,
      code: "INVALID_COST",
      message: `Force Point debit must be a non-negative safe integer, got ${String(amount)}.`,
    };
  }
  const available = getAuthoritativeForcePoints(state, role);
  if (available < amount) {
    return {
      ok: false,
      code: "INSUFFICIENT_FORCE_POINTS",
      message: `${role} needs ${amount} FP, but has ${available} FP.`,
    };
  }
  if (role === "insurgent") {
    let nextHq: HqState;
    if (state.hq.mode === "relocatable_extension") {
      const deb = debitInsurgentPrivateBalance(state.hq, amount);
      if (!deb.ok) {
        return {
          ok: false,
          code: "INSUFFICIENT_FORCE_POINTS",
          message: deb.message,
        };
      }
      nextHq = deb.state;
    } else {
      nextHq = Object.freeze({
        ...state.hq,
        insurgentPrivateBalance: Math.max(0, available - amount),
      });
    }
    const nextBalance = available - amount;
    return {
      ok: true,
      state: Object.freeze({
        ...state,
        hq: nextHq,
        economy: Object.freeze({
          ...state.economy,
          forcePointsByRole: Object.freeze({
            ...state.economy.forcePointsByRole,
            insurgent: nextBalance,
          }),
        }),
      }),
    };
  }
  return {
    ok: true,
    state: Object.freeze({
      ...state,
      economy: Object.freeze({
        ...state.economy,
        forcePointsByRole: Object.freeze({
          ...state.economy.forcePointsByRole,
          hegemony: available - amount,
        }),
      }),
    }),
  };
}

function isLocalUprisingMilitiaTemplate(
  tpl: Pick<UnitTemplateDef, "role" | "category" | "recruitmentCategory">,
): boolean {
  if (tpl.role !== "insurgent") return false;
  if (tpl.recruitmentCategory === "space") return false;
  return tpl.category === "insurgent_garrison" || tpl.category === "militia";
}

function templatesConflict(
  catalogTpl: Pick<
    UnitTemplateDef,
    "id" | "role" | "category" | "forcePointCost" | "recruitmentCategory" | "unitClass" | "atrocityCapabilities" | "recruitmentSources"
  >,
  inlineTpl: Pick<
    UnitTemplateDef,
    "id" | "role" | "category" | "forcePointCost" | "recruitmentCategory" | "unitClass" | "atrocityCapabilities" | "recruitmentSources"
  >,
): boolean {
  return (
    catalogTpl.id !== inlineTpl.id ||
    catalogTpl.role !== inlineTpl.role ||
    catalogTpl.category !== inlineTpl.category ||
    catalogTpl.forcePointCost !== inlineTpl.forcePointCost ||
    catalogTpl.recruitmentCategory !== inlineTpl.recruitmentCategory
  );
}

function readForcePoolRemaining(
  pool: Readonly<Record<string, number>>,
  templateId: string,
): { readonly ok: true; readonly remaining: number } | ProvinceValidationError {
  if (!Object.hasOwn(pool, templateId)) {
    return {
      ok: false,
      code: "FORCE_POOL_EXHAUSTED",
      message: `Force pool has no entry for ${templateId}.`,
    };
  }
  const value = pool[templateId];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return {
      ok: false,
      code: "INVALID_FORCE_POOL",
      message: `Force pool entry for ${templateId} must be a non-negative safe integer.`,
    };
  }
  return { ok: true, remaining: value };
}

/**
 * `province.purchaseUnits` (R-P2-15, R-P2-16, F11, F12):
 * - When `unitCatalog` is supplied, resolves strictly from `unitCatalog` and rejects conflicting
 *   inline `unitTemplate` definitions. Inline-only `unitTemplate` authority is for trusted host callers.
 * - Restricts `uprising_militia` strictly to Insurgent local uprising militia/garrison templates.
 * - Enforces Tier 2 permanent HQ destruction (`hq.destroyed || hq.hqOriginDeploymentsProhibited`)
 *   against HQ-origin deployments (even if caller claims another source while targeting HQ).
 * - Requires own-property safe-integer force-pool entries and debits unified authoritative FP balance.
 */
export function purchaseProvinceUnits(
  state: ProvinceState,
  input: PurchaseUnitsInput,
): PurchaseUnitsResult | ProvinceValidationError {
  if (!Number.isSafeInteger(input.count) || input.count <= 0) {
    return {
      ok: false,
      code: "INVALID_COUNT",
      message: "Unit purchase count must be a positive integer.",
    };
  }

  // Authoritatively resolve unit template: catalog takes strict precedence when supplied (F11).
  let resolvedTemplate:
    | Pick<UnitTemplateDef, "id" | "role" | "category" | "forcePointCost" | "recruitmentCategory" | "unitClass" | "atrocityCapabilities" | "recruitmentSources">
    | undefined;
  if (input.unitCatalog !== undefined) {
    const catalogTemplate = input.unitCatalog.find((u) => u.id === input.unitTemplateId);
    if (catalogTemplate === undefined) {
      return {
        ok: false,
        code: "UNIT_TEMPLATE_NOT_IN_CATALOG",
        message: `Unit template "${input.unitTemplateId}" was not found in authoritative unitCatalog.`,
      };
    }
    if (input.unitTemplate !== undefined && templatesConflict(catalogTemplate, input.unitTemplate)) {
      return {
        ok: false,
        code: "CONFLICTING_UNIT_TEMPLATE",
        message: `Inline unitTemplate conflicts with authoritative unitCatalog entry for "${input.unitTemplateId}".`,
      };
    }
    resolvedTemplate = catalogTemplate;
  } else {
    resolvedTemplate = input.unitTemplate;
  }

  if (resolvedTemplate === undefined) {
    return {
      ok: false,
      code: "UNIT_TEMPLATE_REQUIRED",
      message: `Authoritative unit template is required to purchase "${input.unitTemplateId}".`,
    };
  }
  if (resolvedTemplate.id !== input.unitTemplateId) {
    return {
      ok: false,
      code: "TEMPLATE_ID_MISMATCH",
      message: `Resolved unit template "${resolvedTemplate.id}" does not match requested "${input.unitTemplateId}".`,
    };
  }
  if (resolvedTemplate.role !== input.role) {
    return {
      ok: false,
      code: "ROLE_TEMPLATE_MISMATCH",
      message: `Unit template "${input.unitTemplateId}" belongs to ${resolvedTemplate.role}, not ${input.role}.`,
    };
  }

  // Authoritatively derive deploymentSource on host
  const targetsHqSite =
    input.deployAtHq === true ||
    (input.targetEnvironId !== undefined &&
      state.hq.locationEnvironId !== null &&
      input.targetEnvironId === state.hq.locationEnvironId);
  const resolvedSource: ForcePointDeploymentSource =
    input.role === "insurgent" && targetsHqSite && input.deploymentSource !== "uprising_militia"
      ? "hq_origin"
      : input.deploymentSource;

  if (
    input.role === "insurgent" &&
    resolvedSource === "hq_origin" &&
    (state.hq.destroyed || state.hq.hqOriginDeploymentsProhibited)
  ) {
    return {
      ok: false,
      code: "HQ_ORIGIN_DEPLOYMENT_PROHIBITED",
      message:
        "Hidden HQ has been permanently destroyed; HQ-origin Force Point deployments are prohibited.",
    };
  }

  // R-P2-15: Restrict uprising_militia strictly by role and authoritative template
  if (resolvedSource === "uprising_militia") {
    if (input.role !== "insurgent") {
      return {
        ok: false,
        code: "UPRISING_MILITIA_FORBIDDEN",
        message: "Only Insurgent may deploy local uprising militia.",
      };
    }
    if (!isLocalUprisingMilitiaTemplate(resolvedTemplate)) {
      return {
        ok: false,
        code: "UPRISING_MILITIA_TEMPLATE_FORBIDDEN",
        message: `Unit template "${input.unitTemplateId}" is not eligible for local uprising militia deployment.`,
      };
    }
  }

  const setup = state.clock.strategicStage === "setup";
  if (input.deployable === false || (setup && state.hqMode !== "disabled" && input.role === "hegemony" &&
      input.remainingEligibleHqSites !== undefined && input.remainingEligibleHqSites < 1)) {
    return { ok: false, code: "NO_LEGAL_DEPLOYMENT", message: "Deployment would leave no legal site." };
  }
  const tags: SpecialPurchaseTag[] = [];
  const purchased = { ...state.economy.purchasedCaps?.[input.role] };
  if (resolvedSource !== "uprising_militia") {
    const tag = resolvedTemplate.unitClass;
    if (tag === "elite" || tag === "specialist_ambush") tags.push(tag);
    if (resolvedTemplate.atrocityCapabilities?.length) tags.push("atrocity");
    if (setup && input.role === "insurgent" && tag === "elite") {
      return { ok: false, code: "SETUP_ELITE", message: "Insurgent setup excludes elites." };
    }
    for (const key of tags) {
      const cap = input.caps?.[key] === undefined && key === "atrocity" ? 0 : input.caps?.[key];
      const count = (purchased[key] ?? 0) + input.count;
      if (cap != null && count > cap) return { ok: false, code: "PURCHASE_CAP", message: "Purchase exceeds the match cap." };
      purchased[key] = count;
    }
  }
  const authoritativeUnitCost = resolvedTemplate.forcePointCost;
  if (!Number.isSafeInteger(authoritativeUnitCost) || authoritativeUnitCost < 0) {
    return {
      ok: false,
      code: "INVALID_COST",
      message: `Unit Force Point cost must be a non-negative safe integer, got ${String(authoritativeUnitCost)}.`,
    };
  }
  if (resolvedSource !== "uprising_militia" && authoritativeUnitCost <= 0) {
    return {
      ok: false,
      code: "INVALID_COST",
      message: `Standard unit purchase cost must be positive, got ${authoritativeUnitCost}.`,
    };
  }

  const poolCheck = readForcePoolRemaining(
    state.economy.poolRemainingByTemplate,
    input.unitTemplateId,
  );
  if (!poolCheck.ok) {
    return poolCheck;
  }
  const poolRemaining = poolCheck.remaining;
  if (poolRemaining < input.count) {
    return {
      ok: false,
      code: "FORCE_POOL_EXHAUSTED",
      message: `Force pool for ${input.unitTemplateId} has only ${poolRemaining} unit(s) remaining.`,
    };
  }

  // Local uprising militia uses rebellion yield, not treasury FP; standard purchases debit unified FP
  const totalCost =
    resolvedSource === "uprising_militia" ? 0 : input.count * authoritativeUnitCost;
  const debited = debitProvinceForcePoints(state, input.role, totalCost);
  if (!debited.ok) {
    return debited;
  }

  const nextEconomy: ProvinceEconomyState = Object.freeze({
    ...debited.state.economy,
    ...(tags.length > 0 && { purchasedCaps: { ...state.economy.purchasedCaps, [input.role]: purchased } }),
    poolRemainingByTemplate: Object.freeze({
      ...debited.state.economy.poolRemainingByTemplate,
      [input.unitTemplateId]: poolRemaining - input.count,
    }),
  });
  const nextState: ProvinceState = Object.freeze({
    ...debited.state,
    economy: nextEconomy,
  });

  return Object.freeze({
    ok: true,
    economy: nextEconomy,
    hq: nextState.hq,
    state: nextState,
    totalCost,
    resolvedSource,
  });
}

export interface UpgradePdbInput {
  readonly role: Role;
  readonly planetId: PlanetId;
  readonly targetLevel?: PdbLevel;
  readonly fpCost?: number;
  readonly operation?: "place_up" | "raise_level" | "reduce_level";
}

/**
 * `province.upgradePdb` (R-P2-15 & R-P2-16):
 * Upgrades a controlled planet's PDB by strictly 1 level (0 -> 1 or 1 -> 2) using unified Province Force Points.
 */
export function upgradeProvincePdb(
  state: ProvinceState,
  input: UpgradePdbInput,
):
  | { readonly ok: true; readonly state: ProvinceState; readonly costPaid: number }
  | ProvinceValidationError {
  const planet = Object.hasOwn(state.planets, input.planetId)
    ? state.planets[input.planetId]
    : undefined;
  if (planet === undefined) {
    return { ok: false, code: "UNKNOWN_PLANET", message: `Unknown planet ${input.planetId}.` };
  }
  const action = input.operation ?? "raise_level";
  if (input.operation && state.clock.strategicStage === "setup") {
    return { ok: false, code: "PDB_SETUP", message: "Bases cannot be upgraded during setup." };
  }
  const upgrades = state.economy.pdbUpgradesThisTurn ?? {};
  const prevSpent = Object.hasOwn(upgrades, input.planetId) ? upgrades[input.planetId]! : 0;
  // R-P2-15: Enforce planet control by the upgrading role
  const requiredControlState =
    input.role === "hegemony" ? "hegemony_controlled" : "insurgent_controlled";
  if (planet.controlState !== requiredControlState && !(input.role === "insurgent" && planet.controlState === "rebellion" && action === "place_up")) {
    return {
      ok: false,
      code: "PLANET_NOT_CONTROLLED",
      message: `${input.role} does not control planet ${input.planetId} (state: ${planet.controlState}).`,
    };
  }
  // R-P2-15: Enforce strict single-level upgrade (0 -> 1 or 1 -> 2, never 0 -> 2)
  const level = planet.pdbLevel + (action === "raise_level" ? 1 : action === "reduce_level" ? -1 : 0);
  if (level < 0 || level > 2 || (action === "place_up" && planet.pdbStatus !== "down") ||
      (input.targetLevel !== undefined && input.targetLevel !== level)) {
    return {
      ok: false,
      code: "INVALID_PDB_UPGRADE_LEVEL",
      message: `PDB upgrade must advance strictly 1 level from ${planet.pdbLevel} to ${planet.pdbLevel + 1} (got ${input.targetLevel}).`,
    };
  }
  const cost = input.operation === undefined ? input.fpCost : action === "place_up" ? 1 : action === "raise_level" ? 3 : 0;
  if (cost === undefined || !Number.isSafeInteger(cost) || cost < 0 || (!cost && action !== "reduce_level")) {
    return {
      ok: false,
      code: "INVALID_COST",
      message: `PDB upgrade FP cost must be a positive safe integer, got ${String(input.fpCost)}.`,
    };
  }
  // T2-ORC-ECO-004: Enforce 1-raise / 4-FP per-planet per-turn cap (allowing place_up 1 FP + raise_level 3 FP = 4 FP).
  if (
    (action === "raise_level" && (prevSpent >= 3 || (input.operation === undefined && prevSpent > 0) || prevSpent + cost > 4)) ||
    (action === "place_up" && prevSpent + cost > 4)
  ) {
    return { ok: false, code: "PDB_ALREADY_CHANGED", message: "Base already changed this turn." };
  }

  const debited = debitProvinceForcePoints(state, input.role, cost);
  if (!debited.ok) {
    return debited;
  }

  const nextPdbUpgradesThisTurn =
    action === "reduce_level"
      ? upgrades
      : {
          ...upgrades,
          [input.planetId]:
            action === "raise_level" && input.operation === undefined
              ? Math.max(3, prevSpent + cost)
              : prevSpent + cost,
        };

  const nextState: ProvinceState = Object.freeze({
    ...debited.state,
    economy: { ...debited.state.economy, pdbUpgradesThisTurn: nextPdbUpgradesThisTurn },
    hq: action === "raise_level" && input.role === "insurgent" && state.hqMode === "fixed_baseline" &&
      state.hq.locationPlanetId === input.planetId ? { ...debited.state.hq, hqRevealed: true } : debited.state.hq,
    planets: Object.freeze({
      ...debited.state.planets,
      [input.planetId]: Object.freeze({
        ...planet,
        pdbLevel: level as PdbLevel,
        pdbStatus: action === "place_up" ? "up" : planet.pdbStatus,
      }),
    }),
  });

  return Object.freeze({ ok: true, state: nextState, costPaid: cost });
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
  const targetPlanet = Object.hasOwn(state.planets, input.targetPlanetId)
    ? state.planets[input.targetPlanetId]
    : undefined;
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
  const poolCheck = readForcePoolRemaining(
    state.economy.poolRemainingByTemplate,
    reinf.unitTemplateId,
  );
  if (!poolCheck.ok) {
    return poolCheck;
  }
  const poolRemaining = poolCheck.remaining;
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
      pdbUpgradesThisTurn: {},
      forcePointsByRole: Object.freeze({ insurgent: 0, hegemony: 0 }),
    }),
    expiredByRole,
  });
}

export function recurringProvinceFp(schedule: RecurringFpSchedule, role: Role, turn: number,
  controlledPlanets: readonly { readonly forcePointValue?: number }[] = []): number {
  if (schedule.mode === "controlled_planet_fp_sum") {
    if (turn === 1 && schedule.turn1Zero) return 0;
    return Math.min(schedule.cap ?? Infinity, Math.floor(controlledPlanets.reduce((sum, p) => sum + (p.forcePointValue ?? 0), 0)));
  }
  const rule = schedule[role];
  const override = rule.overridesByTurn?.[String(turn)];
  if (override !== undefined) return override;
  if (turn === 1) return rule.turn1;
  const ins = schedule.insurgent;
  if (role === "hegemony" || !ins.burstTurn) return rule.perTurnAfterTurn1 ?? 0;
  if (turn === ins.burstTurn.turn) return ins.burstTurn.fp;
  return turn < ins.burstTurn.turn ? ins.preBurstPerTurn ?? 0 : ins.perTurnAfterBurst ?? 0;
}
