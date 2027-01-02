import type { RecurringFpSchedule, SpecialPurchaseCaps, SpecialPurchaseTag } from "../../core/campaign.js";
import { applyProvinceFpDelta } from "../queries/economy.js";
import type { UnitTemplateDef } from "../../core/campaign.js";
import type { EnvironId, PdbLevel, PlanetId, Role, UnitTemplateId } from "../../core/ids.js";
import { debitInsurgentPrivateBalance } from "../hq/relocatable.js";
import type { HqState } from "../hq/types.js";
import type { ProvinceEconomyState, ProvinceState, ProvinceValidationError } from "./types.js";

import type { CampaignPack, ScenarioDef } from "../../core/campaign.js";
import type { GameAction } from "../../core/actions.js";
import type { GameState, StarSystemBoardState, UnitState } from "../../core/state.js";
import type { EnvironType } from "../../core/ids.js";
import type { ProvinceSetupStageFrame, ProvinceTurnEconomyFrame, StepResult } from "../../core/frames.js";
import { computeActualController } from "../../core/projection/board.js";
import { resolveEffectiveUnitTemplate, templateSupportsEnvironType, unitCanOccupySurface,
  type EffectiveUnitTemplate } from "../../core/unit-resolve.js";
import { canPurchaseProvinceTemplateCount } from "../queries/economy.js";
import { computeEnvironStackingUsage } from "../queries/stacking.js";
import { isEnvironHqEligibleForSetup } from "../hq/eligibility.js";
import { appendDomainEvent, makePrompt } from "../politics/state-helpers.js";
import type { FrameHandler, RuleContext } from "../contracts.js";
import type { CommittedOffMapEntryOrder, DeferredReinforcementRef, DueReinforcementEntry,
  PendingPurchaseBatch, PersonalEntryOrder, ProvinceBoard } from "./types.js";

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
  if ((input.operation || state.economy.unitPoolRemaining) && state.clock.strategicStage === "setup") {
    return { ok: false, code: "PDB_SETUP", message: "Bases cannot be upgraded during setup." };
  }
  const upgrades = state.economy.pdbUpgradesThisTurn ?? {};
  const previous = Object.hasOwn(upgrades, input.planetId) ? upgrades[input.planetId]! : 0;
  const prevSpent = typeof previous === "number" ? previous : previous.fpSpent;
  // R-P2-15: Enforce planet control by the upgrading role
  const requiredControlState =
    input.role === "hegemony" ? "hegemony_controlled" : "insurgent_controlled";
  if (state.capitalLossLocksPdbPosture && action !== "reduce_level" && !Object.values(state.planets).some(p =>
    (p.isProvincialCapital || p.isCentralGovernmentSeat) && p.controlState === requiredControlState)) {
    return { ok: false, code: "PDB_POSTURE_LOCKED", message: "No controlled seat permits improvements." };
  }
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
          [input.planetId]: state.economy.unitPoolRemaining ? {
            placedUp: action === "place_up" || (typeof previous !== "number" && previous.placedUp),
            levelsRaised: action === "raise_level" ? 1 : typeof previous === "number" ? 0 : previous.levelsRaised,
            fpSpent: prevSpent + cost,
          } :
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

export interface EconomyContext {
  readonly campaign: CampaignPack;
  readonly scenario: ScenarioDef;
  readonly config: RuleContext["ruleset"]["config"];
  readonly templates: ReadonlyMap<string, EffectiveUnitTemplate>;
}

export function provinceEconomyContext(context: RuleContext, id: string): EconomyContext {
  const { campaign } = context;
  const scenario = campaign.scenarios.find(s => s.id === id);
  if (!scenario?.provinceSetup) throw new Error("Province setup required.");
  return { campaign, scenario, config: context.ruleset.config,
    templates: new Map(campaign.units.map(t => [t.id, resolveEffectiveUnitTemplate(t, "province")])) };
}

export function withEconomy(board: ProvinceBoard, changes: Partial<ProvinceEconomyState>): ProvinceBoard {
  const economy = { ...board.province.economy, ...changes };
  return { ...board, province: { ...board.province, economy: { ...economy, unitPoolRemaining: economy.poolRemainingByTemplate } } };
}

export function expireProvinceTreasury(board: ProvinceBoard): ProvinceBoard {
  const { economy } = expireUnspentForcePoints(board.province.economy);
  return { ...board, province: { ...board.province, economy: { ...economy,
    currentTurnAccrualByRole: { insurgent: 0, hegemony: 0 } },
    hq: { ...board.province.hq, insurgentPrivateBalance: 0 } } };
}

export function setupHqSites(board: ProvinceBoard, ctx: EconomyContext) {
  const occupied = new Set(Object.values(board.units).filter(u => u.role === "hegemony" && u.status === "on_map")
    .map(u => u.environId));
  const homes = new Set(Object.values(ctx.campaign.galaxy.populationHomeworlds ?? {}).flat());
  return ctx.campaign.galaxy.systems.flatMap(s => s.planets.filter(p => board.planets[p.id]).flatMap(p =>
    p.environs.map(e => ({
      systemId: s.id, planetId: p.id, environId: e.id, isHqEligible: e.isHqEligible !== false,
      isPopulationHomeworld: homes.has(p.id), hqForbiddenSystem: !!s.hqForbidden,
      hasActiveSecret: !!p.secretEligible && !!ctx.scenario.activeSecretIds?.length,
      occupiedByHegemonyMilitary: occupied.has(e.id), previouslySwept: false,
      hidingCapacity: e.hidingCapacity ?? 0, searchModifier: e.searchModifier ?? 0,
    })))).filter(isEnvironHqEligibleForSetup);
}

export function setupPlanets(board: ProvinceBoard, ctx: EconomyContext, role: Role): string[] {
  const ids = Object.values(board.planets).filter(p => p.controlState === role + "_controlled" ||
    (role === "insurgent" && p.controlState === "rebellion")).map(p => p.id);
  if (role === "insurgent" && !ids.length && ctx.scenario.provinceSetup!.insurgentZeroControlledStartPolicy === "designated_planets") {
    return ctx.scenario.startingInsurgentDeploymentPlanetIds?.filter(id => board.planets[id]) ?? [];
  }
  return ids;
}

export function controlledProvinceSeats(board: ProvinceBoard, ctx: EconomyContext, role: Role): string[] {
  return Object.values(board.planets).filter(p => {
    const def = board.province.planets[p.id]!;
    return (def.isProvincialCapital || def.isCentralGovernmentSeat) && computeActualController(p, board.units, ctx.config) === role;
  }).map(p => p.id);
}

function offMap(board: ProvinceBoard, ctx: EconomyContext, role: Role) {
  return role === "insurgent" && (board.province.clock.strategicStage !== "setup" ||
    !setupPlanets(board, ctx, role).length);
}

function entryRoutes(ctx: EconomyContext, role: Role, allowed?: readonly string[]) {
  return ctx.campaign.galaxy.systems.flatMap(s => s.offMapEntryRoutes ?? []).filter(r =>
    (!r.role || r.role === role) && ctx.scenario.activeSystemIds.includes(r.entrySystemId) &&
    (!allowed || allowed.includes(r.entrySystemId)));
}

function carrierSlots(t: EffectiveUnitTemplate, ctx: EconomyContext) {
  if (!t.mobile || !t.spaceCapable || t.unitClass === "specialist_ambush" || t.environCombat < 1) return 0;
  return ctx.config.corrections.cargoCapacityPolicy === "template_capacity" ? t.transportCapacity ?? 0 : 1;
}

function capacity(board: ProvinceBoard, ctx: EconomyContext, role: Role) {
  const units = Object.values(board.units).map(u => ({ ...u, unitClass: ctx.templates.get(u.templateId)?.unitClass ?? "" }));
  return new Map(ctx.campaign.galaxy.systems.flatMap(s => s.planets.flatMap(p => p.environs.map(e =>
    [e.id, e.size - computeEnvironStackingUsage(units, e.id, role)] as const))));
}

function sites(board: ProvinceBoard, ctx: EconomyContext, unit: UnitState, fixed: boolean) {
  const setup = board.province.clock.strategicStage === "setup";
  const planets = setup ? setupPlanets(board, ctx, unit.role) : controlledProvinceSeats(board, ctx, unit.role);
  const t = ctx.templates.get(unit.templateId)!;
  const starred = !fixed && setup && unit.role === "insurgent" && t.spaceCombat === 3 &&
    (t.environCombat === 2 || t.environCombat === 4);
  const orbit: string[] = [], surface: string[] = [];
  for (const system of ctx.campaign.galaxy.systems) for (const p of system.planets) {
    if (!planets.includes(p.id)) continue;
    const matching = p.environs.filter(e => (!unit.environAffinity || e.environType === unit.environAffinity) &&
      templateSupportsEnvironType(t, e.environType) && (!starred || e.resourceStarred));
    if (t.mobile && t.spaceCapable && ctx.config.purchaseDeploymentMode !== "surface_only" &&
        (!starred || matching.length)) orbit.push(p.id);
    if (unitCanOccupySurface(t)) surface.push(...matching.map(e => e.id));
  }
  return { orbit, surface };
}

// A burst needs a realizable partition, not just sufficient aggregate FP.
// Fill ships before cargo and skip groups with identical unmet constraints.
function canPartitionBurst(templates: EffectiveUnitTemplate[], groups: number, minimum: number, ctx: EconomyContext) {
  if (groups <= 1 || minimum <= 1) return true;
  templates.sort((a, b) => Number(b.mobile) - Number(a.mobile) || b.forcePointCost - a.forcePointCost);
  const bins = Array.from({ length: groups }, () => ({ remaining: minimum, slots: 0, ship: false }));
  const failed = new Set<string>();
  function distribute(i: number): boolean {
    if (bins.every(b => b.ship && b.remaining === 0)) return true;
    const t = templates[i];
    if (!t || bins.filter(b => !b.ship).length > templates.length - i) return false;
    const key = JSON.stringify([i, bins]);
    if (failed.has(key)) return false;
    const tried = new Set<string>();
    for (const [j, bin] of bins.entries()) {
      const shape = JSON.stringify(bin);
      if (tried.has(shape) || (!t.mobile && !bin.slots)) continue;
      tried.add(shape);
      bins[j] = { remaining: Math.max(0, bin.remaining - t.forcePointCost), ship: bin.ship || t.mobile,
        slots: bin.slots + (t.mobile ? carrierSlots(t, ctx) : -1) };
      if (distribute(i + 1)) return true;
      bins[j] = bin;
    }
    failed.add(key);
    return false;
  }
  return distribute(0);
}

// Preserve one HQ candidate, then find an augmenting path for each surface-only counter.
// Unbounded orbit placements never compete for a surface slot.
function jointlyDeployable(board: ProvinceBoard, ctx: EconomyContext, batch: PendingPurchaseBatch) {
  const units = batch.unitIds.map(id => board.units[id]!);
  const { role } = batch;
  if (offMap(board, ctx, role)) {
    const routes = entryRoutes(ctx, role, batch.allowedEntrySystemIds);
    const groups = batch.entryGroupCount ?? 1;
    if (!routes.length || (batch.requireDistinctRoutes && routes.length < groups)) return false;
    let cargo = 0, slots = 0, mobile = 0, cost = 0;
    for (const u of units) {
      const t = ctx.templates.get(u.templateId)!;
      if (t.mobile && t.spaceCapable) { mobile++; slots += carrierSlots(t, ctx); }
      else if (!t.mobile && t.environCombat === 1 && t.spaceCombat === 0) cargo++;
      else return false;
      cost += t.forcePointCost;
    }
    const minimum = batch.minFpPerGroup ?? 0;
    return mobile >= groups && cargo <= slots && cost >= groups * minimum &&
      canPartitionBurst(units.map(u => ctx.templates.get(u.templateId)!), groups, minimum, ctx);
  }
  const free = capacity(board, ctx, role);
  const options = units.map(u => ({ ...sites(board, ctx, u, !!batch.fixed),
    specialist: ctx.templates.get(u.templateId)!.unitClass === "specialist_ambush" })).filter(o => !o.orbit.length);
  const reserved = role === "hegemony" && board.province.clock.strategicStage === "setup" &&
    board.province.hqMode !== "disabled" ? setupHqSites(board, ctx).map(s => s.environId) : [null];
  return reserved.some(site => {
    const occupants = new Map<string, number[]>();
    function place(index: number, seen: Set<string>): boolean {
      const option = options[index]!;
      for (const id of option.surface) {
        if (id === site || seen.has(id)) continue;
        if (option.specialist) return true;
        seen.add(id);
        const assigned = occupants.get(id) ?? [];
        if (assigned.length < free.get(id)!) {
          assigned.push(index);
          occupants.set(id, assigned);
          return true;
        }
        const swap = assigned.findIndex(other => place(other, seen));
        if (swap >= 0) { assigned[swap] = index; return true; }
      }
      return false;
    }
    return options.every((_, index) => place(index, new Set()));
  });
}

interface PurchaseLine { readonly unitTemplateId: string; readonly count: number; readonly environType?: EnvironType }

function stageUnits(board: ProvinceBoard, ctx: EconomyContext, lines: readonly PurchaseLine[], due?: DueReinforcementEntry) {
  const { clock } = board.province;
  const role = clock.activeRole;
  const source = clock.strategicStage === "setup" ? "setup_fp" : role === "insurgent" ? "off_map_fp" : "turn_fp";
  let province = board.province;
  const units = { ...board.units };
  const unitIds: string[] = [];
  let seq = board.allocators.nextEntitySeq;
  const keys = new Set<string>();
  const caps = ctx.scenario.specialPurchaseCapsByRole?.[role];
  for (const line of lines) {
    if (!line || typeof line !== "object") return;
    const t = ctx.templates.get(line.unitTemplateId);
    if (!t || t.role !== role || !Number.isSafeInteger(line.count) || line.count < 1 || line.count > 10000) return;
    const affinity = line.environType ?? t.purchasableEnvironTypes?.[0] ?? t.environAffinity;
    if ((affinity !== undefined && !["urban", "wild", "liquid", "subterranean", "fire", "air"].includes(affinity)) ||
        ((t.purchasableEnvironTypes?.length ?? 0) > 1 && !line.environType) ||
        (affinity !== undefined && !templateSupportsEnvironType(t, affinity)) ||
        (!due && source === "off_map_fp" && affinity !== undefined && affinity !== "urban" && affinity !== "wild")) return;
    const key = JSON.stringify([t.id, affinity]);
    if (keys.has(key)) return;
    keys.add(key);
    const pool = province.economy.poolRemainingByTemplate;
    if ((pool[t.id] ?? 0) < line.count) return;
    if (due) {
      province = { ...province, economy: { ...province.economy,
        poolRemainingByTemplate: { ...pool, [t.id]: pool[t.id]! - line.count } } };
    } else {
      const purchasedCaps = province.economy.purchasedCaps?.[role];
      if (!canPurchaseProvinceTemplateCount({ template: t, role, source, count: line.count,
        poolRemaining: pool[t.id]!, balance: getAuthoritativeForcePoints(province, role),
        ...(caps && { caps }), ...(purchasedCaps && { purchasedCaps }) })) return;
      const purchase = purchaseProvinceUnits(province, { role, unitTemplateId: t.id, unitTemplate: t,
        unitForcePointCost: t.forcePointCost, count: line.count, ...(caps && { caps }),
        deploymentSource: source === "off_map_fp" ? "off_map_reinforcement" : "non_hq_purchase" });
      if (!purchase.ok) return;
      province = purchase.state;
    }
    for (let i = 0; i < line.count; i++) {
      const id = `unit_${role}_${seq}`;
      units[id] = { id, creationOrdinal: seq++, role, templateId: t.id, status: "pool",
        ...(affinity && { environAffinity: affinity }), environId: null, originEnvironId: null,
        revealed: !t.hiddenStrength, movedThisSegment: false, reactedThisSegment: false };
      unitIds.push(id);
    }
  }
  const schedule = ctx.scenario.provinceSetup!.recurringFpSchedule;
  const ins = schedule.mode === "scenario_schedule" && role === "insurgent" ? schedule.insurgent : undefined;
  const burst = source === "off_map_fp" && !due && ins?.burstTurn?.turn === clock.gameTurn ? ins.burstTurn : undefined;
  const batch: PendingPurchaseBatch = { id: `batch_${seq++}`, role, unitIds, source,
    ...(due && { occurrenceId: due.occurrenceId }),
    ...(ins && { allowedEntrySystemIds: ins.allowedEntrySystemIds }),
    ...(burst && { entryGroupCount: burst.entryGroupCount, minFpPerGroup: burst.minFpPerGroup,
      requireDistinctRoutes: burst.requireDistinctRoutes, allowedEntrySystemIds: burst.allowedEntrySystemIds }) };
  const candidate = { ...board, province, units, allocators: { ...board.allocators, nextEntitySeq: seq } };
  if (!unitIds.length || !jointlyDeployable(candidate, ctx, batch)) return;
  return withEconomy(candidate, { pendingPurchases: [...province.economy.pendingPurchases ?? [], batch] });
}

export function hasSetupPurchase(board: ProvinceBoard, ctx: EconomyContext): boolean {
  const role = board.province.clock.activeRole;
  return [...ctx.templates.values()].some(t => t.role === role &&
    (t.purchasableEnvironTypes ?? [t.environAffinity]).some(affinity =>
      !!stageUnits(board, ctx, [{ unitTemplateId: t.id, count: 1, ...(affinity && { environType: affinity }) }])));
}

function incrementPublicCount(board: ProvinceBoard, unit: UnitState, campaign: CampaignPack, delivered: boolean): ProvinceBoard {
  const byTemplate = delivered ? "publicScheduledReinforcementsDeliveredByTemplate" : "publicEliminatedUnitCountsByTemplate";
  const byAffinity = delivered ? "publicScheduledReinforcementsDeliveredByAffinity" : "publicEliminatedUnitCountsByAffinity";
  const totals = board[byTemplate] ?? { insurgent: {}, hegemony: {} };
  const { role, templateId: id, environAffinity: affinity } = unit;
  const next = { ...board, [byTemplate]: { ...totals, [role]: { ...totals[role], [id]: (totals[role][id] ?? 0) + 1 } } };
  const raw = campaign.units.find(t => t.id === id);
  if (!affinity || !raw || (resolveEffectiveUnitTemplate(raw, "province").purchasableEnvironTypes?.length ?? 0) < 2) return next;
  const split = board[byAffinity] ?? { insurgent: {}, hegemony: {} };
  const counts = split[role][id];
  return { ...next, [byAffinity]: { ...split, [role]: { ...split[role],
    [id]: { ...counts, [affinity]: (counts?.[affinity] ?? 0) + 1 } } } };
}

/** Called by entry transit before any losses. Removing the reserve marker makes replay idempotent. */
export function recordProvinceEntryDeparture(board: ProvinceBoard, ids: readonly string[], campaign: CampaignPack): ProvinceBoard {
  const pending = new Set(board.province.economy.scheduledReserveUnitIds);
  for (const id of ids) {
    if (pending.delete(id)) board = incrementPublicCount(board, board.units[id]!, campaign, true);
  }
  return withEconomy(board, { scheduledReserveUnitIds: [...pending] });
}

/**
 * Canonical Province unit elimination accounting:
 * increments `poolRemainingByTemplate`, syncs `unitPoolRemaining` via `withEconomy`,
 * and updates `publicEliminatedUnitCountsByTemplate` / `publicEliminatedUnitCountsByAffinity`
 * while preserving the `status: "eliminated"` record on `board.units` until checkpoint pruning.
 */
export function recordProvinceUnitElimination<B extends StarSystemBoardState>(
  board: B,
  unit: UnitState,
  campaign: CampaignPack,
): B {
  if (!board.province || unit.status === "pool" || unit.status === "eliminated") return board;
  const current = board.units[unit.id];
  if (!current || current.status === "pool" || current.status === "eliminated") return board;
  const units = {
    ...board.units,
    [unit.id]: {
      ...current,
      status: "eliminated" as const,
      planetId: null,
      environId: null,
      carrierUnitId: null,
      orbitalStackKind: null,
    },
  };
  const counted = incrementPublicCount({ ...board, units } as unknown as ProvinceBoard, unit, campaign, false);
  const pool = counted.province.economy?.poolRemainingByTemplate;
  if (!pool || !Object.hasOwn(pool, unit.templateId)) return counted as unknown as B;
  return withEconomy(counted, {
    poolRemainingByTemplate: { ...pool, [unit.templateId]: pool[unit.templateId]! + 1 },
  }) as unknown as B;
}

export function returnToProvincePool(board: ProvinceBoard, id: string, campaign: CampaignPack): ProvinceBoard {
  const unit = board.units[id];
  if (!unit || unit.status === "pool" || unit.status === "eliminated") return board;
  const pool = board.province.economy.poolRemainingByTemplate;
  const units = { ...board.units };
  delete units[id];
  const orbits = { ...board.province.orbits };
  const orbit = unit.planetId && orbits[unit.planetId];
  if (orbit && unit.planetId) {
    const stacks = orbit.uninterceptedIdsByRole;
    const interception = orbit.interceptionStack;
    orbits[unit.planetId] = { ...orbit,
      ...(stacks && { uninterceptedIdsByRole: { ...stacks, [unit.role]: stacks[unit.role].filter(x => x !== id) } }),
      ...(interception && { interceptionStack: { ...interception, committedByRole: { ...interception.committedByRole,
        [unit.role]: interception.committedByRole[unit.role].filter(x => x !== id) } } }) };
  }
  const next = incrementPublicCount({ ...board, units, province: { ...board.province, orbits } }, unit, campaign, false);
  return withEconomy(next, { poolRemainingByTemplate: { ...pool, [unit.templateId]: (pool[unit.templateId] ?? 0) + 1 } });
}

function accrue(board: ProvinceBoard, ctx: EconomyContext): ProvinceBoard {
  const { clock, economy } = board.province;
  if (economy.accruedPlayerTurnOrdinal === clock.playerTurnOrdinal) return board;
  const { activeRole: role, gameTurn: turn } = clock;
  const planets = ctx.campaign.galaxy.systems.flatMap(s => s.planets).filter(p => board.planets[p.id] &&
    computeActualController(board.planets[p.id]!, board.units, ctx.config) === role);
  const amount = recurringProvinceFp(ctx.scenario.provinceSetup!.recurringFpSchedule, role, turn, planets);
  let province = creditProvinceForcePoints(board.province, role, amount, Number.MAX_SAFE_INTEGER);
  const roster = province.pendingOffMapEntryByRole?.[role];
  if (roster?.committedPersonalEntryOrders !== undefined) {
    // Held IDs may still be present in the unentered portion of the roster.
    const operativeIds = [...new Set([...roster.operativeIds, ...(roster.heldOperativeIds ?? [])])];
    const transportIds = [...new Set([...roster.transportIds, ...(roster.heldTransportIds ?? [])])];
    if (operativeIds.length || transportIds.length) {
      province = { ...province, pendingOffMapEntryByRole: {
        ...province.pendingOffMapEntryByRole, [role]: { operativeIds, transportIds },
      } };
    }
  }
  const schedule = ctx.scenario.reinforcements;
  const due: DueReinforcementEntry[] = [];
  const deferred: DeferredReinforcementRef[] = [];
  for (const ref of economy.deferredReinforcements ?? []) {
    const r = schedule.find(x => x.id === ref.reinforcementId)!;
    if (r.role !== role) deferred.push(ref);
    else due.push({ ...r, occurrenceId: ref.occurrenceId, turn: ref.triggeredTurn, count: ref.remainingCount });
  }
  for (const r of schedule) {
    if (r.role === role && r.trigger.kind === "on_turns" && r.trigger.turns.includes(turn)) {
      due.push({ ...r, turn, occurrenceId: `${r.id}_t${turn}` });
    }
  }
  const ordinal = (id: string) => schedule.findIndex(r => r.id === id);
  due.sort((a, b) => a.turn - b.turn || ordinal(a.id) - ordinal(b.id));
  return withEconomy({ ...board, province }, { dueReinforcements: due, deferredReinforcements: deferred,
    accruedPlayerTurnOrdinal: clock.playerTurnOrdinal, purchasingComplete: false,
    currentTurnAccrualByRole: { ...economy.currentTurnAccrualByRole ?? { insurgent: 0, hegemony: 0 }, [role]: amount } });
}

export function pendingBatch(board: ProvinceBoard) {
  return board.province.economy.pendingPurchases?.find(b => b.role === board.province.clock.activeRole && !b.committedEntryOrders);
}

// Resolve only the head occurrence. Later occurrences must see the actual sites chosen by earlier ones.
function reserveDue(board: ProvinceBoard, ctx: EconomyContext,
  notify: (due: DueReinforcementEntry, reason: "pool_exhausted" | "no_legal_site", count: number) => void): ProvinceBoard {
  while (!pendingBatch(board)) {
    const economy = board.province.economy;
    const [due, ...rest] = economy.dueReinforcements ?? [];
    if (!due) break;
    const available = Math.min(due.count, economy.poolRemainingByTemplate[due.unitTemplateId] ?? 0);
    if (available < due.count) notify(due, "pool_exhausted", due.count - available);
    let lo = 0, hi = available;
    let staged = board;
    while (lo < hi) {
      const count = Math.ceil((lo + hi) / 2);
      const result = stageUnits(board, ctx, [{ ...due, count }], due);
      if (result) { lo = count; staged = result; }
      else hi = count - 1;
    }
    const deferred = [...economy.deferredReinforcements ?? []];
    if (lo < available) notify(due, "no_legal_site", available - lo);
    if (lo < available && board.province.clock.gameTurn < ctx.scenario.turnLimit) deferred.push({
      occurrenceId: due.occurrenceId, reinforcementId: due.id, triggeredTurn: due.turn, remainingCount: available - lo,
    });
    board = withEconomy(staged, { dueReinforcements: rest, deferredReinforcements: deferred });
  }
  return board;
}

type Placement = { readonly unitIds: readonly string[]; readonly destination:
  { readonly kind: "environ"; readonly environId: string } | { readonly kind: "orbit"; readonly planetId: string } |
  (Omit<CommittedOffMapEntryOrder, "unitIds"> & { readonly kind: "off_map_entry" }) };

function validEntry(order: CommittedOffMapEntryOrder, board: ProvinceBoard, ctx: EconomyContext, batch: PendingPurchaseBatch) {
  const { destination, targetPlanetId, targetSystemId, entrySystemId, unitIds } = order;
  if (!destination || !targetSystemId || !["orbit", "environ"].includes(destination.kind) || destination.planetId !== targetPlanetId ||
      board.province.planets[targetPlanetId]?.systemId !== targetSystemId ||
      (destination.kind === "environ" && board.environs[destination.environId]?.planetId !== targetPlanetId) ||
      !entryRoutes(ctx, batch.role, batch.allowedEntrySystemIds).some(r =>
        r.routeId === order.entryRouteId && r.entrySystemId === entrySystemId)) return false;
  const reachable = new Set([entrySystemId]);
  for (const id of reachable) {
    const sys = ctx.campaign.galaxy.systems.find(s => s.id === id);
    for (const r of sys?.spaceRoutes ?? []) if (ctx.scenario.activeSystemIds.includes(r.toSystemId)) reachable.add(r.toSystemId);
  }
  if (!reachable.has(targetSystemId)) return false;
  const cargo = new Set<string>();
  const slots = new Map<string, number>();
  let fp = 0, ordinary = false, mobile = false;
  for (const id of unitIds) {
    const t = ctx.templates.get(board.units[id]!.templateId)!;
    fp += t.forcePointCost;
    if (t.mobile && t.spaceCapable) {
      mobile = true;
      if (destination.kind === "environ" && !unitCanOccupySurface(t)) return false;
      if (t.unitClass !== "specialist_ambush") ordinary = true;
      slots.set(id, carrierSlots(t, ctx));
    } else if (!t.mobile && t.environCombat === 1 && t.spaceCombat === 0) cargo.add(id);
    else return false;
  }
  if (!Array.isArray(order.cargoAssignments ?? []) || !Array.isArray(order.escortOperativeIds ?? []) ||
      !Array.isArray(order.escortTransportIds ?? [])) return false;
  for (const pair of order.cargoAssignments ?? []) {
    if (!pair || !cargo.delete(pair.groundUnitId) || !slots.get(pair.carrierUnitId)) return false;
    slots.set(pair.carrierUnitId, slots.get(pair.carrierUnitId)! - 1);
  }
  return mobile && !cargo.size && fp >= (batch.minFpPerGroup ?? 0) &&
    (ordinary || (!order.escortOperativeIds?.length && !order.escortTransportIds?.length));
}

function commitRoster(board: ProvinceBoard, ctx: EconomyContext, orders: readonly CommittedOffMapEntryOrder[],
  personal: readonly PersonalEntryOrder[]): ProvinceBoard | undefined {
  const role = board.province.clock.activeRole;
  const roster = board.province.pendingOffMapEntryByRole?.[role];
  const ops = new Set(roster?.operativeIds);
  const ships = new Set(roster?.transportIds);
  const seats = (id: string) => 1 + ctx.campaign.possessions.possessions.filter(p =>
    p.classificationByProfile[ctx.config.corrections.possessionClassification].countsAsPassenger &&
    board.possessions[p.id]?.ownerOperativeId === id).length;
  const usable = new Map<string, number>();
  for (const id of ships) {
    const ship = board.transports[id];
    const pilot = ship?.ownerOperativeId;
    const def = ctx.campaign.possessions.transports.find(t => t.id === id);
    if (!pilot || !ops.has(pilot) || ship.damaged || !def ||
        !ctx.campaign.characters.some(c => c.id === pilot && c.navigation >= 1)) continue;
    const extra = def.passengers - seats(pilot);
    if (extra >= 0) usable.set(id, extra);
  }
  for (const order of orders) {
    for (const id of order.escortOperativeIds ?? []) {
      const ship = board.operatives[id]?.transportId;
      if (!ops.delete(id) || (ship && !order.escortTransportIds?.includes(ship))) return;
    }
    for (const id of order.escortTransportIds ?? []) if (!ships.delete(id)) return;
  }
  for (const p of personal) {
    if (!p || !Array.isArray(p.passengerIds) || !usable.has(p.transportId) || !ships.delete(p.transportId) ||
        board.transports[p.transportId]?.ownerOperativeId !== p.pilotId || !ops.delete(p.pilotId)) return;
    let left = usable.get(p.transportId)!;
    for (const id of p.passengerIds) {
      if (!ops.delete(id) || board.operatives[id]?.transportId) return;
      left -= seats(id);
    }
    if (left < 0) return;
  }
  if (!roster) return board;
  if (roster.committedPersonalEntryOrders) {
    if (personal.length || orders.some(o => o.escortOperativeIds?.length || o.escortTransportIds?.length)) return;
    return board;
  }
  const escort = orders.some(o => o.unitIds.some(id => {
    const t = ctx.templates.get(board.units[id]!.templateId)!;
    return t.mobile && t.spaceCapable && t.unitClass !== "specialist_ambush";
  }));
  if (escort ? ops.size > 0 : personal.length !== usable.size) return;
  if (!escort) {
    // Pack the lightest passengers first. Equal residual capacities are interchangeable.
    const costs = roster.operativeIds.filter(id => !board.operatives[id]?.transportId).map(seats).sort((a, b) => a - b);
    const bins = [...usable.values()];
    const target = personal.reduce((n, p) => n + p.passengerIds.length, 0) + 1;
    function fits(i: number): boolean {
      if (i === target) return true;
      if (i >= costs.length) return false;
      const seen = new Set<number>();
      for (const [j, size] of bins.entries()) {
        if (size < costs[i]! || seen.has(size)) continue;
        seen.add(size);
        bins[j] = size - costs[i]!;
        if (fits(i + 1)) return true;
        bins[j] = size;
      }
      return false;
    }
    if (target <= costs.length && fits(0)) return;
  }
  return { ...board, province: { ...board.province, committedPersonalEntryOrders: personal,
    pendingOffMapEntryByRole: { ...board.province.pendingOffMapEntryByRole,
      [role]: { ...roster, committedPersonalEntryOrders: personal, heldOperativeIds: [...ops], heldTransportIds: [...ships] } } } };
}

export function deployBatch(board: ProvinceBoard, ctx: EconomyContext, action: GameAction): ProvinceBoard | undefined {
  const payload = action.payload;
  const batch = pendingBatch(board);
  const role = board.province.clock.activeRole;
  const placements = payload["placements"] as readonly Placement[];
  const personal = (payload["personalEntryOrders"] ?? []) as readonly PersonalEntryOrder[];
  if (action.kind !== "province.deployReinforcements" || payload["role"] !== role ||
      !Array.isArray(placements) || !Array.isArray(personal)) return;
  if (!batch) {
    if (placements.length || payload["deploymentKind"] !== "personal_off_map_manifest" ||
        !board.province.pendingOffMapEntryByRole?.[role]) return;
    return commitRoster(board, ctx, [], personal);
  }
  if (payload["deploymentKind"] !== (batch.occurrenceId ? "scheduled_reinforcement" : "staged_purchase") ||
      (payload["instanceId"] !== undefined && payload["instanceId"] !== (batch.occurrenceId ?? batch.id))) return;
  const remaining = new Set(batch.unitIds);
  const free = capacity(board, ctx, role);
  const units = { ...board.units };
  const orbits = { ...board.province.orbits };
  const orders: CommittedOffMapEntryOrder[] = [];
  const remote = offMap(board, ctx, role);
  for (const placement of placements) {
    if (!placement || !Array.isArray(placement.unitIds) || !placement.unitIds.length) return;
    const { unitIds, destination: dest } = placement as Placement;
    if (!dest || !unitIds.every(id => remaining.delete(id))) return;
    if (dest.kind === "off_map_entry") {
      const { kind, ...fields } = dest;
      const order = { ...fields, unitIds };
      if (!remote || !validEntry(order, board, ctx, batch)) return;
      orders.push(order);
      for (const id of unitIds) units[id] = { ...units[id]!, status: "off_map_reserve" };
      continue;
    }
    if (remote) return;
    for (const id of unitIds) {
      const unit = units[id]!;
      const options = sites(board, ctx, unit, !!batch.fixed);
      if (dest.kind === "environ" && options.surface.includes(dest.environId)) {
        if (ctx.templates.get(unit.templateId)!.unitClass !== "specialist_ambush") {
          const available = free.get(dest.environId)!;
          if (available <= 0) return;
          free.set(dest.environId, available - 1);
        }
        units[id] = { ...unit, status: "on_map", environId: dest.environId };
      } else if (dest.kind === "orbit" && options.orbit.includes(dest.planetId)) {
        const orbit = orbits[dest.planetId]!;
        const stacks = orbit.uninterceptedIdsByRole!;
        orbits[dest.planetId] = { ...orbit, uninterceptedIdsByRole: { ...stacks, [role]: [...stacks[role], id] } };
        units[id] = { ...unit, status: "in_orbit", planetId: dest.planetId, orbitalStackKind: "unintercepted" };
      } else return;
      if (batch.occurrenceId) board = incrementPublicCount(board, unit, ctx.campaign, true);
    }
  }
  if (remaining.size || (!remote && personal.length) || (batch.entryGroupCount && orders.length !== batch.entryGroupCount) ||
      (batch.requireDistinctRoutes && new Set(orders.map(o => o.entryRouteId)).size !== orders.length)) return;
  const economy = board.province.economy;
  board = { ...board, units, province: { ...board.province, orbits,
    committedEntryOrders: [...board.province.committedEntryOrders ?? [], ...orders] } };
  if (role === "hegemony" && board.province.clock.strategicStage === "setup" &&
      board.province.hqMode !== "disabled" && !setupHqSites(board, ctx).length) return;
  if (remote) {
    const committed = commitRoster(board, ctx, orders, personal);
    if (!committed) return;
    board = committed;
  }
  return withEconomy(board, {
    pendingPurchases: economy.pendingPurchases?.filter(b => b.id !== batch.id) ?? [],
    ...(remote && batch.occurrenceId && { scheduledReserveUnitIds: [...economy.scheduledReserveUnitIds ?? [], ...batch.unitIds] }),
  });
}

export function purchaseBatch(board: ProvinceBoard, ctx: EconomyContext, action: GameAction) {
  const { activeRole: role, strategicStage } = board.province.clock;
  const source = strategicStage === "setup" ? "setup_fp" : role === "hegemony" ? "turn_fp" : "off_map_fp";
  const lines = action.payload["purchases"];
  if (action.kind !== "province.purchaseUnits" || action.payload["source"] !== source ||
      action.payload["role"] !== role || !Array.isArray(lines)) return;
  return stageUnits(board, ctx, lines);
}

type EconomyFrame = ProvinceSetupStageFrame | ProvinceTurnEconomyFrame;
export function economyPrompt(state: GameState, board: ProvinceBoard, frame: EconomyFrame,
  kind: GameAction["kind"], context: Record<string, unknown>): { state: GameState; step: StepResult } {
  const { activeRole, phase } = board.province.clock;
  const result = makePrompt({ ...state, board: { ...board, activeTurnPhase: phase }, phase, activeTurnRole: activeRole },
    activeRole, kind, context);
  return { state: result.state, step: { kind: "await", frame, decision: { mode: "single", prompt: result.prompt } } };
}

function upgrade(board: ProvinceBoard, ctx: EconomyContext, action: GameAction) {
  const { activeRole: role } = board.province.clock;
  const id = action.payload["planetId"];
  const operation = action.payload["action"] ?? action.payload["operation"];
  if (action.payload["role"] !== role || typeof id !== "string" ||
      (operation !== "place_up" && operation !== "raise_level" && operation !== "reduce_level")) return;
  const planet = board.planets[id];
  if (!planet || (board.province.capitalLossLocksPdbPosture && operation !== "reduce_level" &&
      !controlledProvinceSeats(board, ctx, role).length)) return;
  const exception = role === "insurgent" && planet.controlState === "rebellion" && operation === "place_up" &&
    !Object.values(board.units).some(u => u.status === "on_map" && u.role === "hegemony" &&
      u.environId && planet.environIds.includes(u.environId));
  if (!exception && computeActualController(planet, board.units, ctx.config) !== role) return;
  const province = board.province;
  const planets = Object.fromEntries(Object.values(board.planets).map(p => [p.id, { ...province.planets[p.id]!, ...p }]));
  const result = upgradeProvincePdb({ ...province, planets }, { role, planetId: id, operation });
  if (!result.ok) return;
  const { pdbLevel, pdbStatus } = result.state.planets[id]!;
  return { ...board, province: result.state, planets: { ...board.planets, [id]: { ...planet, pdbLevel, pdbStatus } } };
}

export const handleProvinceTurnEconomyFrame: FrameHandler<"province_turn_economy"> = (state, frame, services, input) => {
  const fault = { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } } as const;
  if (state.board?.province?.clock.phase !== "reinforcements_and_fp") return fault;
  const ctx = provinceEconomyContext(services.context, state.scenarioId);
  const notices: Parameters<typeof appendDomainEvent>[1][] = [];
  const notify: Parameters<typeof reserveDue>[2] = (due, reason, count) => {
    notices.push({
      kind: reason === "pool_exhausted" ? "economy.reinforcementWithheld" : "economy.reinforcementDeferred",
      actorRole: due.role, visibility: due.role, payload: { occurrenceId: due.occurrenceId, count, reason },
    });
  };
  let board = reserveDue(accrue(state.board as ProvinceBoard, ctx), ctx, notify);
  const { activeRole: role, gameTurn: turn } = board.province.clock;
  const needsRoster = () => {
    const roster = board.province.pendingOffMapEntryByRole?.[role];
    return roster && roster.committedPersonalEntryOrders === undefined &&
      (roster.operativeIds.length > 0 || roster.transportIds.length > 0);
  };
  if (input.kind === "action") {
    const { action } = input;
    if (input.role !== role || (action.payload["role"] !== undefined && action.payload["role"] !== role)) return fault;
    const pass = action.payload["pass"] === true;
    if (pendingBatch(board) || (needsRoster() && board.province.economy.purchasingComplete)) {
      const next = deployBatch(board, ctx, action);
      if (!next || pass) return fault;
      board = reserveDue(next, ctx, notify);
    } else if (action.kind === "province.upgradePdb") {
      if (pass) {
        if (!board.province.economy.purchasingComplete || needsRoster()) return fault;
        if (role === "hegemony" && !controlledProvinceSeats(board, ctx, role).length) {
          board = withEconomy(board, { forcePointsByRole: { ...board.province.economy.forcePointsByRole, hegemony: 0 } });
        }
        return { state: notices.reduce<GameState>(appendDomainEvent, { ...state, board }),
          step: { kind: "complete", result: { ...frame, status: "completed", payload: {} } } };
      }
      const next = upgrade(board, ctx, action);
      if (!next) return fault;
      board = next;
    } else if (action.kind === "province.purchaseUnits" && !board.province.economy.purchasingComplete) {
      const next = pass ? withEconomy(board, { purchasingComplete: true }) : purchaseBatch(board, ctx, action);
      if (!next) return fault;
      board = next;
    } else return fault;
  } else if (input.kind !== "enter") return fault;
  state = notices.reduce<GameState>(appendDomainEvent, { ...state, board });
  board = state.board as ProvinceBoard;
  const economy = board.province.economy;
  const pending = pendingBatch(board);
  if (pending || (needsRoster() && economy.purchasingComplete)) {
    return economyPrompt(state, board, frame, "province.deployReinforcements", {
      role,
      deploymentKind: pending
        ? (pending.occurrenceId ? "scheduled_reinforcement" : "staged_purchase")
        : "personal_off_map_manifest",
      ...(pending ? { instanceId: pending.occurrenceId ?? pending.id } : {}),
      queuedReinforcementCount: pending?.unitIds.length ?? 0,
    });
  }
  const availableFp = economy.forcePointsByRole[role];
  return economy.purchasingComplete
    ? economyPrompt(state, board, frame, "province.upgradePdb", { role, availableFp,
      eligiblePdbPlanetIds: Object.keys(board.planets).filter(planetId => ["place_up", "raise_level", "reduce_level"].some(action =>
        upgrade(board, ctx, { kind: "province.upgradePdb", payload: { role, planetId, action } }))) })
    : economyPrompt(state, board, frame, "province.purchaseUnits", { role, turn, availableFp });
};
