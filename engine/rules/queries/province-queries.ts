import { PDB_RAKING_COLUMN } from "./tables/pdb-space.js";
import {
  clampMilitaryColumnBigInt,
  computeUnshiftedMilitaryColumnIndexBigInt,
  lookupMilitaryCrtCell,
  type MilitaryCrtProfile,
} from "./tables/military-crt.js";
import { computeMilitaryHyperjumpProfile, resolveHyperjumpRoll } from "./tables/hyperjump.js";
import { DEFAULT_HQ_CONCEALMENT_MODIFIER, getHqCooldownConfig, getHqRelocationCost } from "./hq-config.js";
/**
 * Pure, browser-safe & AI/UI-safe Tier 2 / Milestone 2A queries (RULES_SPEC_T2 §5.1).
 *
 * Implements all 11 Tier 2 / M2A queries without importing authoritative `GameState`,
 * host RNG, `engine/rules/province/**`, `engine/rules/hq/**`, or any `node:*` module.
 */

import type {
  CharacterDef,
  SpaceRouteDef,
  StarSystemDef,
  StatKey,
} from "../../core/campaign.js";
import type { Preview } from "../../core/client.js";
import type { HqMode, RulesTier, RuleTableMap } from "../../core/config.js";
import type {
  CombatMode,
  EntityId,
  EnvironId,
  LoyaltyLevel,
  PlanetControlState,
  PlanetId,
  Role,
  SystemId,
  UnitId,
} from "../../core/ids.js";
import type { ObservedConditionContext } from "../../core/observed-conditions.js";
import { getEffectiveOperativeStat, type CombatStatModifier } from "../../core/operative-stats.js";
import { evaluateOperativeTraits } from "../../core/trait-resolve.js";
import {
  clampLoyalty,
  clampMilitaryColumn,
  fractionToPercentage,
  isLoyaltyLocked,
  lookupSearchCell,
  lookupSearchTable,
  makeFraction,
  MILITARY_COLUMN_LABELS,
  MILITARY_CRT,
  militaryOddsBaseColumn,
} from "./tables.js";
import type { CheckBreakdown, Fraction, Term } from "./types.js";

export const TIER2_QUERY_NAMES = Object.freeze([
  "previewHyperjump",
  "previewOrbitalInterception",
  "previewSpaceCombat",
  "previewRakingFire",
  "previewOrbitalLanding",
  "previewDeterminedAssault",
  "previewDominoCascade",
  "previewRepairCheck",
  "previewHqRelocation",
  "previewHqDisclosure",
  "previewHqSweep",
] as const);

export type Tier2QueryName = (typeof TIER2_QUERY_NAMES)[number];

// --- 1. previewHyperjump ---

export interface HyperjumpPreviewInput {
  readonly systems: readonly StarSystemDef[];
  readonly fromSystemId: SystemId;
  readonly toSystemId: SystemId;
  readonly stackNavigationRatings: readonly number[];
  readonly spaceLeaderPresent?: boolean;
  readonly useConcealedNav2?: boolean;
  readonly entryJumpDistance?: number;
  readonly entryHazardModifier?: number;
  readonly exceptionalMovementModifier?: number;
  readonly isIndependentPersonalTransport?: boolean;
}

export interface HyperjumpPreview {
  readonly reachable: boolean;
  readonly path: readonly SystemId[];
  readonly totalDifficulty: number;
  readonly effectiveNavigation: number;
  readonly outcomes: Readonly<Record<JumpOutcome, Fraction>>;
  readonly arrivalProbability: Fraction;
  readonly minorDriftProbability: Fraction;
  readonly deepDriftProbability: Fraction;
  readonly breakdown: CheckBreakdown;
}

export interface WeightedRouteResult {
  readonly reachable: boolean;
  readonly path: readonly SystemId[];
  readonly totalJumpDistance: number;
  readonly totalHazardModifier: number;
  readonly totalDifficulty: number;
  readonly exactDifficulty: bigint;
  readonly hops: number;
}

/**
 * Computes the shortest weighted hyperjump route over `spaceRoutes`
 * minimizing `jumpDistance + (hazardModifier ?? 0)` (deterministic Dijkstra,
 * tie-breaking by system declaration order).
 */
export function findShortestSpaceRoute(
  systems: readonly StarSystemDef[],
  fromSystemId: SystemId,
  toSystemId: SystemId,
): WeightedRouteResult {
  const systemOrder = new Map<SystemId, number>();
  const routesBySystem = new Map<SystemId, readonly SpaceRouteDef[]>();
  systems.forEach((sys, idx) => {
    systemOrder.set(sys.id, idx);
    routesBySystem.set(sys.id, sys.spaceRoutes ?? []);
  });

  if (!systemOrder.has(fromSystemId) || !systemOrder.has(toSystemId)) {
    return Object.freeze({
      reachable: false,
      path: Object.freeze([]),
      totalJumpDistance: Infinity,
      totalHazardModifier: 0,
      exactDifficulty: 0n,
      totalDifficulty: Infinity,
      hops: 0,
    });
  }

  if (fromSystemId === toSystemId) {
    return Object.freeze({
      reachable: true,
      path: Object.freeze([fromSystemId]),
      totalJumpDistance: 0,
      totalHazardModifier: 0,
      exactDifficulty: 0n,
      totalDifficulty: 0,
      hops: 0,
    });
  }

  const dist = new Map<SystemId, bigint>();
  const jumpDist = new Map<SystemId, bigint>();
  const hazardDist = new Map<SystemId, bigint>();
  const prev = new Map<SystemId, SystemId>();
  const visited = new Set<SystemId>();

  dist.set(fromSystemId, 0n);
  jumpDist.set(fromSystemId, 0n);
  hazardDist.set(fromSystemId, 0n);

  while (true) {
    let bestNode: SystemId | null = null;
    let bestCost: bigint | undefined;
    let bestOrder = Infinity;

    for (const [sysId, cost] of dist.entries()) {
      if (visited.has(sysId)) continue;
      const ord = systemOrder.get(sysId) ?? Infinity;
      if (bestCost === undefined || cost < bestCost || (cost === bestCost && ord < bestOrder)) {
        bestCost = cost;
        bestNode = sysId;
        bestOrder = ord;
      }
    }

    if (bestCost === undefined || bestNode === null || bestNode === toSystemId) {
      break;
    }

    visited.add(bestNode);
    const edges = routesBySystem.get(bestNode) ?? [];
    for (const edge of edges) {
      if (visited.has(edge.toSystemId)) continue;
      const edgeHazard = edge.hazardModifier ?? 0;
      const edgeWeight = BigInt(edge.jumpDistance) + BigInt(edgeHazard);
      const candidateCost = bestCost + edgeWeight;
      const currentCost = dist.get(edge.toSystemId) ?? Infinity;
      if (candidateCost < currentCost) {
        dist.set(edge.toSystemId, candidateCost);
        jumpDist.set(edge.toSystemId, (jumpDist.get(bestNode) ?? 0n) + BigInt(edge.jumpDistance));
        hazardDist.set(edge.toSystemId, (hazardDist.get(bestNode) ?? 0n) + BigInt(edgeHazard));
        prev.set(edge.toSystemId, bestNode);
      }
    }
  }

  if (!dist.has(toSystemId)) {
    return Object.freeze({
      reachable: false,
      path: Object.freeze([]),
      totalJumpDistance: Infinity,
      totalHazardModifier: 0,
      exactDifficulty: 0n,
      totalDifficulty: Infinity,
      hops: 0,
    });
  }

  const path: SystemId[] = [];
  let cursor: SystemId | undefined = toSystemId;
  while (cursor !== undefined) {
    path.push(cursor);
    cursor = prev.get(cursor);
  }
  path.reverse();

  return Object.freeze({
    reachable: true,
    path: Object.freeze(path),
    totalJumpDistance: Number(jumpDist.get(toSystemId)),
    totalHazardModifier: Number(hazardDist.get(toSystemId)),
    exactDifficulty: dist.get(toSystemId)!,
    totalDifficulty: Number(dist.get(toSystemId)),
    hops: Math.max(0, path.length - 1),
  });
}

export interface HyperjumpCheckInput {
  readonly stackNavigationRatings: readonly number[];
  readonly routeDifficulty: number | bigint;
  readonly spaceLeaderPresent?: boolean;
  readonly useConcealedNav2?: boolean;
  readonly exceptionalMovementModifier?: number;
  readonly isIndependentPersonalTransport?: boolean;
  readonly targetSystemId?: SystemId;
}

export function buildHyperjumpProfile(input: HyperjumpCheckInput) {
  const military = computeMilitaryHyperjumpProfile(
    input.stackNavigationRatings.map(spaceCombat => ({ spaceCombat })),
    !!input.spaceLeaderPresent, !!input.useConcealedNav2 && !input.isIndependentPersonalTransport,
  );
  const stackSizePenalty = input.isIndependentPersonalTransport ? 0 : military.stackPenalty;
  const navigation = BigInt(military.baseNav) - BigInt(stackSizePenalty) + BigInt(input.exceptionalMovementModifier ?? 0);
  return {
    minStackNavigation: military.baseNav, stackSizePenalty, effectiveNavigation: Number(navigation),
    navigation, routeDifficulty: input.routeDifficulty, deficit: BigInt(input.routeDifficulty) - navigation,
    targetSystemId: input.targetSystemId,
  };
}

export type HyperjumpProfile = ReturnType<typeof buildHyperjumpProfile>;
export const jumpOutcomes = {
  "-": "arrived", "1": "minor_drift", "2": "deep_drift", "1D": "minor_drift_damage",
  "2D": "deep_drift_damage", "2E": "deep_drift_disaster",
} as const;
export type JumpOutcome = (typeof jumpOutcomes)[keyof typeof jumpOutcomes];

export function previewHyperjump(input: HyperjumpPreviewInput): Preview<HyperjumpPreview> {
  if (input.stackNavigationRatings.length === 0) {
    return { kind: "unknown", reason: "incomplete_draft" };
  }
  const route = findShortestSpaceRoute(input.systems, input.fromSystemId, input.toSystemId);
  if (!route.reachable) {
    return { kind: "unknown", reason: "not_applicable" };
  }
  const difficulty = route.exactDifficulty + BigInt(input.entryJumpDistance ?? 0) + BigInt(input.entryHazardModifier ?? 0);
  const profile = buildHyperjumpProfile({ ...input, routeDifficulty: difficulty });
  const { minStackNavigation: minNav, stackSizePenalty: sizePenalty, effectiveNavigation } = profile;
  const exMod = input.exceptionalMovementModifier ?? 0;
  const counts: Record<JumpOutcome, number> = {
    arrived: 0, minor_drift: 0, deep_drift: 0, minor_drift_damage: 0, deep_drift_damage: 0, deep_drift_disaster: 0,
  };
  for (let die = 1; die <= 6; die++) {
    counts[jumpOutcomes[resolveHyperjumpRoll(difficulty, profile.navigation, die).cell]]++;
  }
  const outcomes = Object.fromEntries(Object.entries(counts).map(([key, n]) => [key, makeFraction(n, 6)])) as Record<JumpOutcome, Fraction>;
  const arrivalProbability = outcomes.arrived;
  const minorDriftProbability = makeFraction(counts.minor_drift + counts.minor_drift_damage, 6);
  const deepDriftProbability = makeFraction(counts.deep_drift + counts.deep_drift_damage + counts.deep_drift_disaster, 6);
  const terms: Term[] = [
    { label: "Minimum stack navigation", delta: minNav },
    { label: "Route difficulty (jump + hazard)", delta: -Number(difficulty) },
  ];
  if (sizePenalty > 0) terms.push({ label: "Stack size penalty", delta: -sizePenalty });
  if (exMod !== 0) terms.push({ label: "Exceptional movement modifier", delta: exMod });

  return {
    kind: "exact",
    value: Object.freeze({
      reachable: true,
      path: Object.freeze(route.path),
      totalDifficulty: Number(difficulty),
      outcomes,
      effectiveNavigation,
      arrivalProbability,
      minorDriftProbability,
      deepDriftProbability,
      breakdown: Object.freeze({
        title: "Hyperjump Navigation Check",
        baseLabel: `${input.fromSystemId} -> ${input.toSystemId}`,
        terms: Object.freeze(terms),
        finalColumnOrTarget: profile.deficit < 0n ? "Automatic arrival" : "Roll d6 + " + profile.deficit,
        probability: arrivalProbability,
        percentage: fractionToPercentage(arrivalProbability),
        notes: Object.freeze([`Route hops: ${Math.max(0, route.path.length - 1)}`]),
      }),
    }),
  };
}

// --- 2. previewOrbitalInterception ---

export interface OrbitalInterceptionPreviewInput {
  readonly kind: "entry_exit" | "stationary";
  readonly allowStationaryOrbitalInterception: boolean;
  readonly eligibleInterceptorUnitIds: readonly UnitId[];
  readonly totalInterceptorStrength: number;
  readonly targetStackStrength: number;
  readonly alreadyActiveInterceptionStack: boolean;
}

export interface OrbitalInterceptionPreview {
  readonly legal: boolean;
  readonly wholeStackCommitted: boolean;
  readonly consumesInterceptorsForTurn: true;
  readonly excludesFromOrbitalDetection: true;
  readonly totalInterceptorStrength: number;
  readonly reason: string | null;
  readonly breakdown: CheckBreakdown;
}

export function previewOrbitalInterception(
  input: OrbitalInterceptionPreviewInput,
): Preview<OrbitalInterceptionPreview> {
  let legal = true;
  let reason: string | null = null;
  if (input.kind === "stationary" && !input.allowStationaryOrbitalInterception) {
    legal = false;
    reason = "Stationary orbital interception is disabled.";
  } else if (input.alreadyActiveInterceptionStack) {
    legal = false;
    reason = "Voluntary reinforcement of an active interception stack is prohibited.";
  } else if (input.eligibleInterceptorUnitIds.length === 0 || input.totalInterceptorStrength < 1) {
    legal = false;
    reason = "No eligible uncommitted interceptors in orbit.";
  }

  return {
    kind: "exact",
    value: Object.freeze({
      legal,
      wholeStackCommitted: legal,
      consumesInterceptorsForTurn: true,
      excludesFromOrbitalDetection: true,
      totalInterceptorStrength: input.totalInterceptorStrength,
      reason,
      breakdown: Object.freeze({
        title:
          input.kind === "stationary"
            ? "Stationary Orbital Interception"
            : "Orbital Entry/Exit Interception",
        baseLabel: `${input.eligibleInterceptorUnitIds.length} interceptor(s)`,
        terms: Object.freeze([
          { label: "Committed interceptor strength", delta: input.totalInterceptorStrength },
          { label: "Target stack strength", delta: input.targetStackStrength },
        ]),
        finalColumnOrTarget: legal ? "Mandatory space battle prior to optional battles" : "Ineligible",
        notes: Object.freeze([
          "Whole-stack commitment; consumes interceptors for turn.",
          "Intercepting forces are strictly excluded from orbital detection strength.",
        ]),
      }),
    }),
  };
}

function sumBigIntComponents(values: readonly (number | bigint)[]): bigint {
  let total = 0n;
  for (const v of values) {
    total += BigInt(v);
  }
  return total;
}

// --- 3. previewSpaceCombat ---

export interface SpaceCombatPreviewInput {
  readonly determinedAssault?: boolean;
  readonly largeBattleCasualtyScaling?: boolean;
  readonly attackerSpaceStrength?: number | bigint;
  readonly defenderSpaceStrength?: number | bigint;
  readonly attackerUnitStrengths?: readonly (number | bigint)[];
  readonly defenderUnitStrengths?: readonly (number | bigint)[];
  readonly attackerSpaceLeadership: number | bigint;
  readonly defenderSpaceLeadership: number | bigint;
  readonly attackerPosture?: "standard" | "press" | "evasive" | "withdraw";
  readonly defenderPosture?: "standard" | "press" | "evasive" | "withdraw";
  readonly extraColumnShift?: number;
  readonly concealedEnemyUnits?: boolean;
  readonly tableOverrides?: Partial<RuleTableMap>;
  readonly crtProfile?: MilitaryCrtProfile;
}

export interface SpaceCombatPreview {
  readonly breakdown: CheckBreakdown;
  readonly baseColumnKey: string;
  readonly finalColumnKey: string;
  readonly attackerLossRange: readonly [number, number];
  readonly defenderLossRange: readonly [number, number];
}

export function previewSpaceCombat(
  input: SpaceCombatPreviewInput,
): Preview<SpaceCombatPreview> {
  if (input.concealedEnemyUnits) {
    return { kind: "unknown", reason: "concealed_enemy_units" };
  }
  const attBig =
    input.attackerUnitStrengths !== undefined
      ? sumBigIntComponents(input.attackerUnitStrengths)
      : BigInt(input.attackerSpaceStrength ?? 0);
  const defBig =
    input.defenderUnitStrengths !== undefined
      ? sumBigIntComponents(input.defenderUnitStrengths)
      : BigInt(input.defenderSpaceStrength ?? 0);
  if (attBig <= 0n || defBig <= 0n) {
    return { kind: "unknown", reason: "incomplete_draft" };
  }

  const baseCol = computeUnshiftedMilitaryColumnIndexBigInt(attBig, defBig);
  const terms: Term[] = [];
  let shift = input.determinedAssault ? -2 : 0;
  if (input.determinedAssault) terms.push({ label: "Determined assault", delta: -2 });

  const leadDiff = BigInt(input.attackerSpaceLeadership) - BigInt(input.defenderSpaceLeadership);
  if (leadDiff !== 0n) {
    terms.push({ label: "Space leadership differential", delta: Number(leadDiff) });
  }
  if (input.attackerPosture === "press") {
    shift += 1;
    terms.push({ label: "Attacker press posture", delta: 1 });
  } else if (input.attackerPosture === "evasive") {
    shift -= 1;
    terms.push({ label: "Attacker evasive posture", delta: -1 });
  }
  if (input.defenderPosture === "evasive") {
    shift -= 1;
    terms.push({ label: "Defender evasive posture", delta: -1 });
  }
  if (input.extraColumnShift !== undefined && input.extraColumnShift !== 0) {
    shift += input.extraColumnShift;
    terms.push({ label: "Extra column shift", delta: input.extraColumnShift });
  }

  const finalCol = clampMilitaryColumnBigInt(BigInt(baseCol) + leadDiff + BigInt(shift));
  const multiplier = provinceLossMultiplier(
    attBig + defBig,
    input.largeBattleCasualtyScaling,
    input.determinedAssault,
  );
  const profile: MilitaryCrtProfile = input.crtProfile ?? "province_strict";
  const atkLosses: number[] = [];
  const defLosses: number[] = [];
  for (let die = 1; die <= 6; die += 1) {
    const cell = lookupMilitaryCrtCell(finalCol, die, input.tableOverrides, profile);
    atkLosses.push(cell.attackerLoss * multiplier);
    defLosses.push(cell.defenderLoss * multiplier);
  }
  const attackerLossRange: readonly [number, number] = [Math.min(...atkLosses), Math.max(...atkLosses)];
  const defenderLossRange: readonly [number, number] = [Math.min(...defLosses), Math.max(...defLosses)];

  return {
    kind: "exact",
    value: Object.freeze({
      baseColumnKey: MILITARY_COLUMN_LABELS[baseCol]!,
      finalColumnKey: MILITARY_COLUMN_LABELS[finalCol]!,
      attackerLossRange,
      defenderLossRange,
      breakdown: Object.freeze({
        title: "Space Combat Odds",
        baseLabel: `${attBig}:${defBig} (${MILITARY_COLUMN_LABELS[baseCol]!})`,
        terms: Object.freeze(terms),
        finalColumnOrTarget: MILITARY_COLUMN_LABELS[finalCol]!,
        notes: Object.freeze([
          "Loaded ground units are excluded from space combat and lost if their carrier is destroyed.",
        ]),
      }),
    }),
  };
}

// --- 4. previewRakingFire ---

export interface RakingFirePreviewInput {
  readonly pdbLevel: 1 | 2;
  readonly targetStrength?: number | bigint;
  readonly targetUnitStrengths?: readonly (number | bigint)[];
  readonly extraColumnShift?: number;
  readonly tableOverrides?: Partial<RuleTableMap>;
  readonly crtProfile?: MilitaryCrtProfile;
}

export interface RakingFirePreview {
  readonly breakdown: CheckBreakdown;
  readonly finalColumnKey: string;
  readonly targetLossRange: readonly [number, number];
  readonly firerLossRange: readonly [0, 0];
  readonly survivorsContinueMovement: true;
}

export function previewRakingFire(input: RakingFirePreviewInput): Preview<RakingFirePreview> {
  const targetBig =
    input.targetUnitStrengths !== undefined
      ? sumBigIntComponents(input.targetUnitStrengths)
      : BigInt(input.targetStrength ?? 0);
  if (targetBig <= 0n) {
    return { kind: "unknown", reason: "incomplete_draft" };
  }
  const baseCol = PDB_RAKING_COLUMN[input.pdbLevel];
  const finalCol = clampMilitaryColumn(baseCol + (input.extraColumnShift ?? 0));
  const profile: MilitaryCrtProfile = input.crtProfile ?? "province_strict";
  const targetLosses: number[] = [];
  for (let die = 1; die <= 6; die += 1) {
    const cell = lookupMilitaryCrtCell(finalCol, die, input.tableOverrides, profile);
    targetLosses.push(cell.defenderLoss);
  }
  const targetLossRange: readonly [number, number] = [
    Math.min(...targetLosses),
    Math.max(...targetLosses),
  ];

  return {
    kind: "exact",
    value: Object.freeze({
      finalColumnKey: MILITARY_COLUMN_LABELS[finalCol]!,
      targetLossRange,
      firerLossRange: Object.freeze([0, 0] as const),
      survivorsContinueMovement: true,
      breakdown: Object.freeze({
        title: "One-Sided Raking Fire",
        baseLabel: `PDB level ${input.pdbLevel} (${MILITARY_COLUMN_LABELS[baseCol]!})`,
        terms: Object.freeze(
          input.extraColumnShift ? [{ label: "Column shift", delta: input.extraColumnShift }] : [],
        ),
        finalColumnOrTarget: MILITARY_COLUMN_LABELS[finalCol]!,
        notes: Object.freeze([
          "One-sided fire per crossing; firer takes 0 return losses and survivors continue movement.",
        ]),
      }),
    }),
  };
}

// --- 5. previewOrbitalLanding ---

export interface OrbitalLandingPreviewInput {
  readonly landingUnitIds: readonly UnitId[];
  readonly opposingOrbitalBlockerCount: number;
}

export interface OrbitalLandingPreview {
  readonly totalLandingUnits: number;
  readonly requiredBlockedCount: number;
  readonly guaranteedLandedCount: number;
  readonly requiresPriorityOrder: boolean;
  readonly breakdown: CheckBreakdown;
}

export function previewOrbitalLanding(
  input: OrbitalLandingPreviewInput,
): Preview<OrbitalLandingPreview> {
  if (input.landingUnitIds.length === 0) {
    return { kind: "unknown", reason: "incomplete_draft" };
  }
  const distinctIds = Array.from(new Set<UnitId>(input.landingUnitIds));
  if (distinctIds.length !== input.landingUnitIds.length) {
    return { kind: "unknown", reason: "incomplete_draft" };
  }
  const requiredBlockedCount = Math.min(
    distinctIds.length,
    Math.max(0, input.opposingOrbitalBlockerCount),
  );
  const guaranteedLandedCount = distinctIds.length - requiredBlockedCount;

  return {
    kind: "exact",
    value: Object.freeze({
      totalLandingUnits: distinctIds.length,
      requiredBlockedCount,
      guaranteedLandedCount,
      requiresPriorityOrder: requiredBlockedCount > 0 && distinctIds.length > 1,
      breakdown: Object.freeze({
        title: "Orbital Surface Landing & 1-for-1 Blockade",
        baseLabel: `${distinctIds.length} landing unit(s)`,
        terms: Object.freeze([
          { label: "Opposing orbital blockers (1-for-1)", delta: -requiredBlockedCount },
        ]),
        finalColumnOrTarget: `${guaranteedLandedCount} land, ${requiredBlockedCount} blocked at most`,
        notes: Object.freeze([
          "Rank all movers. Blocking applies from the end of the order.",
        ]),
      }),
    }),
  };
}

// --- 6. previewDeterminedAssault ---

export function provinceLossMultiplier(total: bigint, largeBattle = false, assault = false) {
  const scale = !largeBattle ? 1 : total >= 40n ? 3 : total >= 20n ? 2 : 1;
  return scale * (assault ? 2 : 1);
}

export interface DeterminedAssaultPreviewInput {
  readonly largeBattleCasualtyScaling?: boolean;
  readonly declarerRole: Role;
  readonly attackerRole: Role;
  readonly attackingUnitStrengths: readonly (number | bigint)[];
  readonly defenderStrength?: number | bigint;
  readonly defenderUnitStrengths?: readonly (number | bigint)[];
  readonly targetIsPdb: boolean;
  readonly leaderDifferential?: number | bigint;
  readonly attackerLeadership?: number | bigint;
  readonly defenderLeadership?: number | bigint;
  readonly extraColumnShift?: number;
  readonly tableOverrides?: Partial<RuleTableMap>;
  readonly crtProfile?: MilitaryCrtProfile;
}

export interface DeterminedAssaultPreview {
  readonly eligible: boolean;
  readonly ineligibilityReason: string | null;
  readonly baseColumnKey: string | null;
  readonly finalColumnKey: string | null;
  readonly doubledAttackerLossRange: readonly [number, number] | null;
  readonly doubledDefenderLossRange: readonly [number, number] | null;
  readonly breakdown: CheckBreakdown;
}

export function previewDeterminedAssault(
  input: DeterminedAssaultPreviewInput,
): Preview<DeterminedAssaultPreview> {
  let eligible = true;
  let ineligibilityReason: string | null = null;
  if (input.declarerRole !== input.attackerRole) {
    eligible = false;
    ineligibilityReason = "Determined Assault is attacker-only.";
  } else if (input.targetIsPdb) {
    eligible = false;
    ineligibilityReason = "Determined Assault excludes Planetary Defense Base targets.";
  } else if (input.attackingUnitStrengths.length === 0) {
    eligible = false;
    ineligibilityReason = "No participating attacking units.";
  } else if (input.attackingUnitStrengths.some((s) => BigInt(s) < 3n)) {
    eligible = false;
    ineligibilityReason = "Every participating attacking unit must have strength >= 3.";
  }

  const defBig =
    input.defenderUnitStrengths !== undefined
      ? sumBigIntComponents(input.defenderUnitStrengths)
      : BigInt(input.defenderStrength ?? 0);

  if (!eligible || defBig <= 0n) {
    return {
      kind: "exact",
      value: Object.freeze({
        eligible: false,
        ineligibilityReason: ineligibilityReason ?? "No defending strength.",
        baseColumnKey: null,
        finalColumnKey: null,
        doubledAttackerLossRange: null,
        doubledDefenderLossRange: null,
        breakdown: Object.freeze({
          title: "Determined Assault",
          baseLabel: "Ineligible",
          terms: Object.freeze([]),
          finalColumnOrTarget: "Ineligible",
          notes: Object.freeze([ineligibilityReason ?? "No defending strength."]),
        }),
      }),
    };
  }

  const attackerStrength = sumBigIntComponents(input.attackingUnitStrengths);
  const baseCol = computeUnshiftedMilitaryColumnIndexBigInt(attackerStrength, defBig);
  const leadBig =
    input.leaderDifferential !== undefined
      ? BigInt(input.leaderDifferential)
      : BigInt(input.attackerLeadership ?? 0) - BigInt(input.defenderLeadership ?? 0);
  const extra = input.extraColumnShift ?? 0;
  const finalCol = clampMilitaryColumnBigInt(BigInt(baseCol) - 2n + leadBig + BigInt(extra));
  const multiplier = provinceLossMultiplier(
    attackerStrength + defBig,
    input.largeBattleCasualtyScaling,
    true,
  );
  const profile: MilitaryCrtProfile = input.crtProfile ?? "province_strict";
  const atkLosses: number[] = [];
  const defLosses: number[] = [];
  for (let die = 1; die <= 6; die += 1) {
    const cell = lookupMilitaryCrtCell(finalCol, die, input.tableOverrides, profile);
    atkLosses.push(cell.attackerLoss * multiplier);
    defLosses.push(cell.defenderLoss * multiplier);
  }

  const terms: Term[] = [{ label: "Determined Assault shift", delta: -2 }];
  if (leadBig !== 0n) terms.push({ label: "Leadership differential", delta: Number(leadBig) });
  if (extra !== 0) terms.push({ label: "Extra column shift", delta: extra });

  return {
    kind: "exact",
    value: Object.freeze({
      eligible: true,
      ineligibilityReason: null,
      baseColumnKey: MILITARY_COLUMN_LABELS[baseCol]!,
      finalColumnKey: MILITARY_COLUMN_LABELS[finalCol]!,
      doubledAttackerLossRange: Object.freeze([Math.min(...atkLosses), Math.max(...atkLosses)] as const),
      doubledDefenderLossRange: Object.freeze([Math.min(...defLosses), Math.max(...defLosses)] as const),
      breakdown: Object.freeze({
        title: `Determined Assault (-2 Shift, ${multiplier}x Losses Both Sides)`,
        baseLabel: `${attackerStrength}:${defBig} (${MILITARY_COLUMN_LABELS[baseCol]!})`,
        terms: Object.freeze(terms),
        finalColumnOrTarget: MILITARY_COLUMN_LABELS[finalCol]!,
        notes: Object.freeze([
          `All participating attacking units have strength >= 3; PDB targets excluded; losses scaled ${multiplier}x for BOTH sides.`,
        ]),
      }),
    }),
  };
}

// --- 7. previewDominoCascade ---

export type DominoTriggerFamily =
  | "diplomacy_or_coup_shift_gte_2"
  | "rebellion_start_or_stop"
  | "insurgent_control_acquired";

export type DominoDirection = "toward_insurgent" | "toward_hegemony";

export interface DominoTriggerEvent {
  readonly family: DominoTriggerFamily;
  readonly sourcePlanetId: PlanetId;
  readonly direction: DominoDirection;
  /** For Family 1 (`diplomacy_or_coup_shift_gte_2`), the loyalty shift magnitude (must be >= 2). */
  readonly shiftMagnitude?: number;
  /** Marks a queued rebellion trigger. */
  readonly isSecondaryCascade?: boolean;
}

export interface DominoPreviewPlanet {
  readonly systemId?: SystemId;
  readonly isCentralSeat?: boolean;
  readonly provinceId?: EntityId;
  readonly planetId: PlanetId;
  readonly loyalty: LoyaltyLevel;
  readonly controlState: PlanetControlState;
  readonly isProvincialCapital: boolean;
  readonly starFaringPopulations: readonly EntityId[];
}

export type DominoQuotaSource = "system" | { readonly populationId: EntityId };
export interface DominoContext {
  readonly rebellionPropagationEligibility?: boolean;
  readonly selections?: readonly { readonly planetId: PlanetId; readonly quotaSource: DominoQuotaSource }[];
  readonly planets: readonly DominoPreviewPlanet[];
  /**
   * Maps each star-faring population ID to its homeworld planet IDs.
   * Homeworld exception: a population's homeworld is NOT shifted by domino originating
   * from a colony world (propagates outward from homeworlds or between non-homeworld peers,
   * and provincial capitals are protected against standard domino shifts).
   */
  readonly populationHomeworlds: Readonly<Record<EntityId, readonly PlanetId[]>>;
}

export interface DominoShiftEntry {
  readonly targetPlanetId: PlanetId;
  readonly sharedPopulations: readonly EntityId[];
  readonly beforeLoyalty: LoyaltyLevel;
  readonly afterLoyalty: LoyaltyLevel;
  readonly quotaSource: DominoQuotaSource;
  readonly delta: number;
  readonly wave: number;
  readonly sourcePlanetId: PlanetId;
}

export interface DominoSkippedEntry {
  readonly planetId: PlanetId;
  readonly reason:
    | "source_planet"
    | "loyalty_locked"
    | "provincial_capital_protected"
    | "population_homeworld_exception"
    | "no_shared_population"
    | "already_targeted_deduplicated"
    | "quota_exhausted"
    | "already_at_extreme";
}

export interface DominoCascadeResult {
  readonly triggered: boolean;
  readonly triggerRejectedReason: string | null;
  readonly shifts: readonly DominoShiftEntry[];
  readonly skipped: readonly DominoSkippedEntry[];
  readonly delayedSecondaryTriggers: readonly DominoTriggerEvent[];
}

export function evaluateDominoCascade(
  trigger: DominoTriggerEvent,
  context: DominoContext,
): DominoCascadeResult {
  if (
    trigger.family === "diplomacy_or_coup_shift_gte_2" &&
    (trigger.shiftMagnitude === undefined || trigger.shiftMagnitude < 2)
  ) {
    return Object.freeze({
      triggered: false,
      triggerRejectedReason: "Diplomacy/Coup domino requires a single qualifying shift of >= 2 spaces.",
      shifts: Object.freeze([]),
      skipped: Object.freeze([]),
      delayedSecondaryTriggers: Object.freeze([]),
    });
  }

  const sourcePlanet = context.planets.find((p) => p.planetId === trigger.sourcePlanetId);
  if (sourcePlanet === undefined) {
    return Object.freeze({
      triggered: false,
      triggerRejectedReason: "Unknown source planet.",
      shifts: Object.freeze([]),
      skipped: Object.freeze([]),
      delayedSecondaryTriggers: Object.freeze([]),
    });
  }

  const sourcePops = new Set<EntityId>(sourcePlanet.starFaringPopulations);
  const sign = trigger.direction === "toward_insurgent" ? -1 : 1;
  const shifts: DominoShiftEntry[] = [];
  const skipped: DominoSkippedEntry[] = [];
  const delayedSecondaryTriggers: DominoTriggerEvent[] = [];
  const targetedSet = new Set<PlanetId>([sourcePlanet.planetId]);

  const f1 = trigger.family === "diplomacy_or_coup_shift_gte_2";
  const f3 = trigger.family === "insurgent_control_acquired";
  const quotas = new Map<string, number>();
  for (const pop of sourcePops) {
    const home = Object.hasOwn(context.populationHomeworlds, pop) && context.populationHomeworlds[pop]?.includes(sourcePlanet.planetId);
    quotas.set(pop, home ? Infinity : f1 ? 1 : 2);
  }
  let systemRemaining = f1 ? 1 : Infinity;
  const byId = new Map(context.planets.map(x => [x.planetId, x]));
  const selections = context.selections ?? context.planets.map(x => ({ planetId: x.planetId, quotaSource: undefined }));
  for (const selection of selections) {
    const candidate = byId.get(selection.planetId);
    if (!candidate) continue;
    const sameSystem = sourcePlanet.systemId !== undefined && candidate.systemId === sourcePlanet.systemId;
    if (candidate.planetId === sourcePlanet.planetId) {
      skipped.push(Object.freeze({ planetId: candidate.planetId, reason: "source_planet" }));
      continue;
    }

    const sharedAll = candidate.starFaringPopulations.filter((pop) => sourcePops.has(pop));
    if (!sameSystem && sharedAll.length === 0) {
      skipped.push(Object.freeze({ planetId: candidate.planetId, reason: "no_shared_population" }));
      continue;
    }

    if (targetedSet.has(candidate.planetId)) {
      skipped.push(
        Object.freeze({ planetId: candidate.planetId, reason: "already_targeted_deduplicated" }),
      );
      continue;
    }

    // Provincial capital protection
    if ((candidate.isProvincialCapital || candidate.isCentralSeat) && !sourcePlanet.isProvincialCapital && !sourcePlanet.isCentralSeat) {
      skipped.push(
        Object.freeze({ planetId: candidate.planetId, reason: "provincial_capital_protected" }),
      );
      continue;
    }

    // Loyalty locked on rebellion / insurgent_controlled planets
    if (isLoyaltyLocked(candidate.controlState) || (sign < 0 ? candidate.loyalty === 2 : candidate.loyalty <= (f1 ? -1 : -2))) {
      skipped.push(Object.freeze({ planetId: candidate.planetId, reason: "loyalty_locked" }));
      continue;
    }

    // Homeworld exception: if candidate is a homeworld for a shared population,
    // a colony (non-homeworld) source does not domino-shift that population's homeworld.
    const qualifyingPops = sharedAll.filter((pop) => {
      const homeworlds = Object.hasOwn(context.populationHomeworlds, pop)
        ? (context.populationHomeworlds[pop] ?? [])
        : [];
      const candidateIsHomeworld = homeworlds.includes(candidate.planetId);
      const sourceIsHomeworld = homeworlds.includes(sourcePlanet.planetId);
      if ((candidateIsHomeworld && !(f3 && sourceIsHomeworld)) ||
          (!(f3 && sourceIsHomeworld) && candidate.provinceId !== sourcePlanet.provinceId)) {
        return false;
      }
      return true;
    });

    if (!sameSystem && qualifyingPops.length === 0) {
      skipped.push(
        Object.freeze({ planetId: candidate.planetId, reason: "population_homeworld_exception" }),
      );
      continue;
    }

    const requested = selection.quotaSource;
    const population = qualifyingPops.find(id => (quotas.get(id) ?? 0) > 0 &&
      (requested === undefined || (requested !== "system" && requested.populationId === id)));
    const system = sameSystem && systemRemaining > 0 && (!requested || requested === "system");
    if (!system && population === undefined) {
      skipped.push({ planetId: candidate.planetId, reason: "quota_exhausted" });
      continue;
    }
    const afterLoyalty = clampLoyalty(candidate.loyalty + sign);
    const startsRebellion = sign < 0 && candidate.loyalty === -2 &&
      (f3 || (!f1 && context.rebellionPropagationEligibility === true));
    if (!startsRebellion && afterLoyalty === candidate.loyalty) {
      skipped.push({ planetId: candidate.planetId, reason: "already_at_extreme" });
      continue;
    }
    if (system) systemRemaining--;
    else quotas.set(population!, quotas.get(population!)! - 1);
    // Deduplicated: at most 1 shift per target planet regardless of how many populations match
    targetedSet.add(candidate.planetId);
    shifts.push(
      Object.freeze({
        targetPlanetId: candidate.planetId,
        sharedPopulations: Object.freeze(qualifyingPops),
        beforeLoyalty: candidate.loyalty,
        afterLoyalty,
        quotaSource: system ? "system" : { populationId: population! },
        delta: afterLoyalty - candidate.loyalty,
        wave: trigger.isSecondaryCascade === true ? 2 : 1,
        sourcePlanetId: sourcePlanet.planetId,
      }),
    );

    if (startsRebellion) {
      delayedSecondaryTriggers.push(
        Object.freeze({
          family: "rebellion_start_or_stop",
          sourcePlanetId: candidate.planetId,
          direction: trigger.direction,
          isSecondaryCascade: true,
        }),
      );
    }
  }

  return Object.freeze({
    triggered: true,
    triggerRejectedReason: null,
    shifts: Object.freeze(shifts),
    skipped: Object.freeze(skipped),
    delayedSecondaryTriggers: Object.freeze(delayedSecondaryTriggers),
  });
}

export interface DominoCascadePreviewInput extends DominoContext, DominoTriggerEvent {}

export interface DominoCascadePreview {
  readonly triggered: boolean;
  readonly affectedPlanets: readonly {
    readonly planetId: PlanetId;
    readonly beforeLoyalty: LoyaltyLevel;
    readonly afterLoyalty: LoyaltyLevel;
    readonly sharedPopulations: readonly EntityId[];
  }[];
  readonly protectedPlanetIds: readonly PlanetId[];
  readonly breakdown: CheckBreakdown;
}

export function previewDominoCascade(
  input: DominoCascadePreviewInput,
): Preview<DominoCascadePreview> {
  if (
    input.family === "diplomacy_or_coup_shift_gte_2" &&
    (input.shiftMagnitude === undefined || input.shiftMagnitude < 2)
  ) {
    return {
      kind: "exact",
      value: Object.freeze({
        triggered: false,
        affectedPlanets: Object.freeze([]),
        protectedPlanetIds: Object.freeze([]),
        breakdown: Object.freeze({
          title: "Star-Faring Domino Cascade",
          baseLabel: input.sourcePlanetId,
          terms: Object.freeze([]),
          finalColumnOrTarget: "Not triggered (shift < 2)",
          notes: Object.freeze(["Diplomacy/Coup domino requires a single shift >= 2 spaces."]),
        }),
      }),
    };
  }

  const result = evaluateDominoCascade(input, input);
  if (!result.triggered) return { kind: "unknown", reason: "not_applicable" };
  const affected = result.shifts.map(x => ({ planetId: x.targetPlanetId, beforeLoyalty: x.beforeLoyalty,
    afterLoyalty: x.afterLoyalty, sharedPopulations: x.sharedPopulations }));
  const protectedIds = result.skipped.filter(x => x.reason !== "source_planet").map(x => x.planetId);
  return {
    kind: "exact",
    value: Object.freeze({
      triggered: true,
      affectedPlanets: Object.freeze(affected),
      protectedPlanetIds: Object.freeze(protectedIds),
      breakdown: Object.freeze({
        title: "Star-Faring Domino Cascade",
        baseLabel: `${input.sourcePlanetId} (${input.family})`,
        terms: Object.freeze([
          { label: "Affected planets", delta: affected.length },
          { label: "Protected / exempt planets", delta: protectedIds.length },
        ]),
        finalColumnOrTarget: `${affected.length} planet(s) shifted ${input.direction}`,
        notes: Object.freeze(["Deduplicated to at most 1 shift per target planet per wave."]),
      }),
    }),
  };
}

// --- 8. previewRepairCheck ---

export interface RepairCheckPreviewInput {
  readonly autoRepairAllStacked?: boolean;
  readonly itemAlreadyAttemptedThisPhase?: boolean;
  readonly repairerAttemptsThisPhase?: number;
  readonly itemKind: "possession" | "transport";
  readonly damaged: boolean;
  readonly nonRepairable: boolean;
  readonly repairerNavigation: number;
  readonly repairerIntelligence: number;
  readonly repairerIsElite: boolean;
  readonly traitBonus?: number;
}

export interface RepairCheckPreview {
  readonly eligible: boolean;
  readonly checkStat: "navigation" | "intelligence";
  readonly targetNumber: number;
  readonly successProbability: Fraction;
  readonly breakdown: CheckBreakdown;
}

export function previewRepairCheck(
  input: RepairCheckPreviewInput,
): Preview<RepairCheckPreview> {
  const checkStat = input.itemKind === "transport" ? "navigation" : "intelligence";
  if (!input.damaged || input.nonRepairable || input.itemAlreadyAttemptedThisPhase ||
      (!input.autoRepairAllStacked && (input.repairerAttemptsThisPhase ?? 0) >= 1)) {
    const reason = !input.damaged ? "Item is not damaged." : input.nonRepairable ? "Item is non-repairable." : "Repair limit reached.";
    return {
      kind: "exact",
      value: Object.freeze({
        eligible: false,
        checkStat,
        targetNumber: 0,
        successProbability: makeFraction(0, 6),
        breakdown: Object.freeze({
          title: "Possession / Transport Repair Check",
          baseLabel: reason,
          terms: Object.freeze([]),
          finalColumnOrTarget: "Ineligible",
          probability: makeFraction(0, 6),
          percentage: 0,
          notes: Object.freeze([reason]),
        }),
      }),
    };
  }

  const baseStat = checkStat === "navigation" ? input.repairerNavigation : input.repairerIntelligence;

  const traitBonus = input.traitBonus ?? 0;
  const targetNumber = input.autoRepairAllStacked ? 6 : Math.max(0, Math.min(6, baseStat + traitBonus));
  const successProbability = makeFraction(targetNumber, 6);

  const terms: Term[] = [{ label: `Repairer ${checkStat}`, delta: baseStat }];
  if (traitBonus !== 0) terms.push({ label: "Trait modifier", delta: traitBonus });

  return {
    kind: "exact",
    value: Object.freeze({
      eligible: true,
      checkStat,
      targetNumber,
      successProbability,
      breakdown: Object.freeze({
        title: "Possession / Transport Repair Check",
        baseLabel: `${input.itemKind} (${checkStat})`,
        terms: Object.freeze(terms),
        finalColumnOrTarget: input.autoRepairAllStacked ? "Automatic repair" : `Roll <= ${targetNumber} on d6`,
        probability: successProbability,
        percentage: fractionToPercentage(successProbability),
        notes: Object.freeze(["Executed strictly at start of Mission Phase."]),
      }),
    }),
  };
}

// --- 9. previewHqRelocation ---

export interface HqRelocationPreviewInput {
  readonly viewerRole: Role;
  readonly hqMode: HqMode;
  readonly tier: "province" | "galactic";
  readonly hqDestroyed: boolean;
  readonly alreadyInTransit: boolean;
  readonly isStartOfInsurgentCharacterMovement: boolean;
  readonly cooldownRemainingPlayerTurns: number;
  readonly insurgentPrivateBalance: number;
  readonly destinationEligible: boolean;
  readonly hasEligibleOwnerTransport: boolean;
  /** Optional campaign override matching `RulesetConfig.hqRelocationCooldownPlayerTurns`. */
  readonly hqRelocationCooldownPlayerTurns?: number;
  /** Optional campaign override matching `RulesetConfig.hqRelocationInterruptionCooldownPlayerTurns`. */
  readonly hqRelocationInterruptionCooldownPlayerTurns?: number;
}

export interface HqRelocationPreview {
  readonly eligible: boolean;
  readonly cost: number;
  readonly currencyLabel: "FP" | "RP";
  readonly cooldownOnSuccessPlayerTurns: number;
  readonly cooldownOnInterruptPlayerTurns: number;
  readonly ineligibilityReasons: readonly string[];
  readonly breakdown: CheckBreakdown;
}

export function previewHqRelocation(
  input: HqRelocationPreviewInput,
): Preview<HqRelocationPreview> {
  // Never expose Insurgent private HQ relocation preview to Hegemony
  if (input.viewerRole !== "insurgent") {
    return { kind: "unknown", reason: "not_applicable" };
  }
  const cost = getHqRelocationCost(input.tier);
  const currencyLabel = input.tier === "province" ? "FP" : "RP";
  const { normalCooldown: cooldownOnSuccessPlayerTurns, interruptedCooldown: cooldownOnInterruptPlayerTurns } =
    getHqCooldownConfig(input.tier, input);

  const reasons: string[] = [];
  if (input.hqMode !== "relocatable_extension") reasons.push("hqMode is not relocatable_extension.");
  if (input.hqDestroyed) reasons.push("HQ has been destroyed.");
  if (input.alreadyInTransit) reasons.push("HQ is already in transit.");
  if (!input.isStartOfInsurgentCharacterMovement) {
    reasons.push("Must initiate strictly at start of Insurgent Character Movement.");
  }
  if (input.cooldownRemainingPlayerTurns > 0) {
    reasons.push(`Cooldown active (${input.cooldownRemainingPlayerTurns} Player Turns remaining).`);
  }
  if (input.insurgentPrivateBalance < cost) {
    reasons.push(`Requires ${cost} ${currencyLabel} (non-refundable).`);
  }
  if (!input.destinationEligible) reasons.push("Destination environ is not HQ-eligible or occupied by Hegemony military.");
  if (!input.hasEligibleOwnerTransport) {
    reasons.push("Requires undamaged friendly personal transport piloted by owner (navigation >= 1).");
  }

  return {
    kind: "exact",
    value: Object.freeze({
      eligible: reasons.length === 0,
      cost,
      currencyLabel,
      cooldownOnSuccessPlayerTurns,
      cooldownOnInterruptPlayerTurns,
      ineligibilityReasons: Object.freeze(reasons),
      breakdown: Object.freeze({
        title: "Hidden HQ Relocation",
        baseLabel: `${cost} ${currencyLabel} (private, non-refundable)`,
        terms: Object.freeze([
          { label: "Success cooldown (Player Turns)", delta: cooldownOnSuccessPlayerTurns, privateToViewer: true },
          { label: "Interruption cooldown (Player Turns)", delta: cooldownOnInterruptPlayerTurns, privateToViewer: true },
        ]),
        finalColumnOrTarget: reasons.length === 0 ? "Eligible to initiate" : "Ineligible",
        notes: Object.freeze(
          reasons.length > 0
            ? reasons
            : ["Completes at next Hegemony Control Checkpoint before victory evaluation."],
        ),
      }),
    }),
  };
}

// --- 10. previewHqDisclosure ---

type Encounter = { readonly kind: "undetected" | "detected_undamaged" | "detected_damaged" | "destroyed" };

export type HqDisclosurePreviewInput = {
  readonly viewerRole: Role;
  readonly hqMode: HqMode;
  readonly wasPreviouslyRevealed: boolean;
} & ({
  readonly kind: "relocation";
  readonly departureOutcome: Encounter;
  readonly arrivalOutcome?: Encounter;
  readonly courierOutcome: "undamaged" | "damaged" | "destroyed_at_departure" | "destroyed_at_arrival";
  readonly destinationRecheckPassed: boolean;
} | {
  readonly kind: "pdb_change";
  readonly atHqPlanet: boolean;
  readonly operation: "place_up" | "raise_level" | "reduce_level";
});

export interface HqDisclosurePreview {
  readonly resultingHqRevealed: boolean;
  readonly silentClearBeforeVictory: boolean;
  readonly emitsDepartureSighting: boolean;
  readonly emitsArrivalSighting: boolean;
  readonly appendsImmutableConfirmation: boolean;
  readonly summary: string;
  readonly breakdown: CheckBreakdown;
}

export function previewHqDisclosure(
  input: HqDisclosurePreviewInput,
): Preview<HqDisclosurePreview> {
  if (input.viewerRole !== "insurgent") return { kind: "unknown", reason: "unrevealed_target_state" };
  const pdb = input.kind === "pdb_change";
  if (!pdb && input.hqMode !== "relocatable_extension") return { kind: "unknown", reason: "not_applicable" };
  const lostOnDeparture = !pdb && (input.courierOutcome === "destroyed_at_departure" || input.departureOutcome.kind === "destroyed");
  const lostOnArrival = !pdb && (input.courierOutcome === "destroyed_at_arrival" || input.arrivalOutcome?.kind === "destroyed");
  const departureDetected =
    !pdb &&
    (lostOnDeparture ||
      input.departureOutcome.kind !== "undetected" ||
      (input.courierOutcome === "damaged" && input.arrivalOutcome === undefined));
  const arrivalDetected =
    !pdb &&
    !lostOnDeparture &&
    input.destinationRecheckPassed &&
    (lostOnArrival ||
      (input.arrivalOutcome !== undefined && input.arrivalOutcome.kind !== "undetected"));
  if (pdb || !input.destinationRecheckPassed || lostOnDeparture || lostOnArrival) {
    const reveal = pdb && input.atHqPlanet && input.operation === "raise_level" && input.hqMode === "fixed_baseline";
    const summary = pdb ? (reveal ? "HQ disclosed by base upgrade." : "No new disclosure.") : "Relocation interrupted. HQ stays at origin.";
    return { kind: "exact", value: {
      resultingHqRevealed: input.wasPreviouslyRevealed || reveal,
      silentClearBeforeVictory: false, emitsDepartureSighting: departureDetected, emitsArrivalSighting: arrivalDetected,
      appendsImmutableConfirmation: reveal && !input.wasPreviouslyRevealed, summary,
      breakdown: { title: "HQ disclosure", baseLabel: input.kind, terms: [], finalColumnOrTarget: summary, notes: [] },
    } };
  }
  const anyDetected = departureDetected || arrivalDetected;
  let resultingHqRevealed: boolean;
  let silentClearBeforeVictory = false;
  let appendsImmutableConfirmation = false;
  let summary: string;

  if (!input.wasPreviouslyRevealed) {
    resultingHqRevealed = false;
    summary = anyDetected
      ? "Previously unrevealed HQ: generic planet-level sighting(s) only; hqRevealed stays false."
      : "Previously unrevealed HQ, undetected: silent completion; hqRevealed stays false.";
  } else if (!anyDetected) {
    resultingHqRevealed = false;
    silentClearBeforeVictory = true;
    summary =
      "Previously revealed HQ, neither detected: silent clear (hqRevealed = false before victory eval); prior immutable facts preserved.";
  } else {
    resultingHqRevealed = true;
    appendsImmutableConfirmation = true;
    summary =
      "Previously revealed HQ, detected: hqRevealed stays true and appends immutable destination confirmation.";
  }

  return {
    kind: "exact",
    value: Object.freeze({
      resultingHqRevealed,
      silentClearBeforeVictory,
      emitsDepartureSighting: departureDetected,
      emitsArrivalSighting: arrivalDetected,
      appendsImmutableConfirmation,
      summary,
      breakdown: Object.freeze({
        title: "HQ Relocation Disclosure (2x4 Matrix)",
        baseLabel: input.wasPreviouslyRevealed ? "Previously revealed" : "Previously unrevealed",
        terms: Object.freeze([
          { label: "Departure detected", delta: departureDetected ? "Yes" : "No" },
          { label: "Arrival detected", delta: arrivalDetected ? "Yes" : "No" },
        ]),
        finalColumnOrTarget: resultingHqRevealed ? "hqRevealed = true" : "hqRevealed = false",
        notes: Object.freeze([summary]),
      }),
    }),
  };
}

// --- 11. previewHqSweep ---

export interface HqSweepPreviewInput {
  readonly environId: EnvironId;
  readonly isPubliclyHqEligible: boolean;
  readonly environHidingCapacity: number;
  readonly environSearchModifier: number;
  readonly hqConcealmentModifier?: number;
  readonly rawSearchStrength: number;
  readonly searcherBonusDelta?: number;
  readonly mode: "character" | "military";
  readonly tableOverrides?: Partial<RuleTableMap>;
  readonly possibleSearchStrengths?: readonly number[];
  readonly concealedStrengthRange?: readonly [number, number];
}

export interface HqSweepPreview {
  readonly legalPublicly: boolean;
  readonly effectiveHiding: number;
  readonly effectiveSearchValue: number;
  readonly foundProbabilityIfPresent: Fraction;
  readonly consumesRng: boolean;
  readonly breakdown: CheckBreakdown;
}

/**
 * Pure public HQ Sweep odds preview (`previewHqSweep`):
 * Strictly public — NEVER inspects whether HQ is actually in the environ (zero legality oracle).
 * Uses exact formula: `EffectiveHiding = environ.hidingCapacity + hqConcealmentModifier` (default +2).
 */
export function previewHqSweep(input: HqSweepPreviewInput): Preview<HqSweepPreview> {
  if (!input.isPubliclyHqEligible) {
    return { kind: "unknown", reason: "not_applicable" };
  }
  const concealmentMod = input.hqConcealmentModifier ?? DEFAULT_HQ_CONCEALMENT_MODIFIER;
  const effectiveHiding = input.environHidingCapacity + concealmentMod;
  const searcherBonus = input.searcherBonusDelta ?? 0;

  const buildSweepPreview = (rawStrength: number): HqSweepPreview => {
    const effectiveSearchValue = rawStrength + input.environSearchModifier + searcherBonus;
    const cell = lookupSearchCell(effectiveSearchValue, effectiveHiding, input.tableOverrides);
    const lookup = lookupSearchTable(effectiveSearchValue, effectiveHiding, input.tableOverrides);
    const foundProb = lookup.foundProbability;
    const consumesRng = cell.consumesRng;
    const targetLabel =
      cell.kind === "impossible"
        ? "Impossible (0/6)"
        : cell.kind === "auto_found"
          ? "Auto-Found (6/6)"
          : `Roll <= ${cell.threshold} on d6`;
    const terms: Term[] = [
      { label: "Raw search strength", delta: rawStrength },
      { label: "Environ search modifier", delta: input.environSearchModifier },
      { label: "Environ hiding capacity", delta: input.environHidingCapacity },
      { label: "HQ concealment modifier", delta: concealmentMod },
    ];
    if (searcherBonus !== 0) {
      terms.push({ label: "Searcher item/trait bonus", delta: searcherBonus });
    }
    return Object.freeze({
      legalPublicly: true,
      effectiveHiding,
      effectiveSearchValue,
      foundProbabilityIfPresent: foundProb,
      consumesRng,
      breakdown: Object.freeze({
        title: "HQ Sweep Odds (Public)",
        baseLabel: `${input.environId} (${input.mode} search)`,
        terms: Object.freeze(terms),
        finalColumnOrTarget: targetLabel,
        probability: foundProb,
        percentage: fractionToPercentage(foundProb),
        notes: Object.freeze([
          input.mode === "character"
            ? "Character search auto-detects searchers even on miss."
            : "Military search reveals and commits all friendly military units in environ.",
          "Miss or absence emits uniform negative_hq_search(environ, publicSearchStrength).",
        ]),
      }),
    });
  };

  let candidateStrengths: number[] | null = null;
  if (input.possibleSearchStrengths !== undefined && input.possibleSearchStrengths.length > 0) {
    candidateStrengths = [...input.possibleSearchStrengths];
  } else if (input.concealedStrengthRange !== undefined) {
    const [lo, hi] = input.concealedStrengthRange;
    if (hi > lo) {
      candidateStrengths = [];
      for (let s = lo; s <= hi; s += 1) {
        candidateStrengths.push(s);
      }
    }
  }

  if (candidateStrengths !== null && candidateStrengths.length > 1) {
    const compareFrac = (a: Fraction, b: Fraction): number => {
      const lhs = BigInt(a.numerator) * BigInt(b.denominator);
      const rhs = BigInt(b.numerator) * BigInt(a.denominator);
      return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
    };
    let lower = buildSweepPreview(candidateStrengths[0]!);
    let upper = lower;
    for (let i = 1; i < candidateStrengths.length; i += 1) {
      const cur = buildSweepPreview(candidateStrengths[i]!);
      if (compareFrac(cur.foundProbabilityIfPresent, lower.foundProbabilityIfPresent) < 0) {
        lower = cur;
      }
      if (compareFrac(cur.foundProbabilityIfPresent, upper.foundProbabilityIfPresent) > 0) {
        upper = cur;
      }
    }
    if (
      compareFrac(lower.foundProbabilityIfPresent, upper.foundProbabilityIfPresent) === 0 &&
      lower.consumesRng === upper.consumesRng
    ) {
      return { kind: "exact", value: lower };
    }
    return { kind: "bounded", lower, upper };
  }

  return {
    kind: "exact",
    value: buildSweepPreview(candidateStrengths?.[0] ?? input.rawSearchStrength),
  };
}

function combinations(n: number, k: number): bigint {
  if (k < 0 || k > n) return 0n;
  let result = 1n;
  for (let i = 1; i <= Math.min(k, n - k); i++) result = result * BigInt(n - i + 1) / BigInt(i);
  return result;
}

export function exactFraction(n: bigint, d: bigint): Fraction {
  if (d <= 0n || n < 0n || n > d) throw new RangeError("Invalid probability");
  let a = n, b = d;
  while (b) [a, b] = [b, a % b];
  n /= a;
  d /= a;
  return { numerator: Number(n), denominator: Number(d), ...(d > BigInt(Number.MAX_SAFE_INTEGER)
    ? { exactNumerator: String(n), exactDenominator: String(d) } : {}) };
}

function checkCounts(total: number, hits: number, draws: number, k: number) {
  if (![total, hits, draws, k].every(x => Number.isSafeInteger(x) && x >= 0) || hits > total || !total) {
    throw new RangeError("Invalid mission draw counts");
  }
}

export function hypergeometricAtLeastK(total: number, hits: number, draws: number, k: number): Fraction {
  checkCounts(total, hits, draws, k);
  if (draws > total) throw new RangeError("Draws exceed deck size");
  let n = 0n;
  for (let i = k; i <= Math.min(draws, hits); i++) n += combinations(hits, i) * combinations(total - hits, draws - i);
  return exactFraction(n, combinations(total, draws));
}

export function binomialAtLeastK(draws: number, hits: number, k: number, total = 36): Fraction {
  checkCounts(total, hits, draws, k);
  let n = 0n;
  for (let i = k; i <= draws; i++) {
    n += combinations(draws, i) * BigInt(hits) ** BigInt(i) * BigInt(total - hits) ** BigInt(draws - i);
  }
  return exactFraction(n, BigInt(total) ** BigInt(draws));
}

export interface ReshuffleDeckOddsInput {
  readonly drawPileSize: number;
  readonly drawPileHits: number;
  readonly discardPileSize: number;
  readonly discardPileHits: number;
  readonly ordinaryDraws: number;
  readonly bonusDraws: number;
  readonly minLetters: number;
}

/**
 * 3-regime exact BigInt reshuffle-aware card-draw probability calculator:
 * - Ordinary draws go to discard immediately and participate in any subsequent reshuffle.
 * - Bonus draws are reserved out of the discard pile and never reshuffle back in.
 */
export function computeReshuffleAwareMissionOdds(input: ReshuffleDeckOddsInput): Fraction {
  const {
    drawPileSize: D,
    drawPileHits: HD,
    discardPileSize: C,
    discardPileHits: HC,
    ordinaryDraws: ord,
    bonusDraws: bonus,
    minLetters: k,
  } = input;
  if (
    ![D, HD, C, HC, ord, bonus, k].every((x) => Number.isSafeInteger(x) && x >= 0) ||
    HD > D ||
    HC > C ||
    D + C <= 0
  ) {
    throw new RangeError("Invalid reshuffle-aware mission draw counts");
  }
  if (k <= 0) return { numerator: 1, denominator: 1 };
  if (ord + bonus <= 0) return { numerator: 0, denominator: 1 };

  // Regime 3: Reshuffle occurs during ordinary draws (ord > D)
  if (ord > D) {
    const remK1 = k - HD;
    if (remK1 <= 0) return { numerator: 1, denominator: 1 };
    const remOrd1 = ord - D;
    const fullDeck = D + C;
    const fullHits = HD + HC;
    const fullCycles = Math.floor(remOrd1 / fullDeck);
    const remK2 = remK1 - fullCycles * fullHits;
    if (remK2 <= 0) return { numerator: 1, denominator: 1 };
    const finalOrd = remOrd1 - fullCycles * fullDeck;
    return computeReshuffleAwareMissionOdds({
      drawPileSize: fullDeck,
      drawPileHits: fullHits,
      discardPileSize: 0,
      discardPileHits: 0,
      ordinaryDraws: finalOrd,
      bonusDraws: bonus,
      minLetters: remK2,
    });
  }

  // Regime 1: No reshuffle needed (ord + bonus <= D)
  if (ord + bonus <= D) {
    return hypergeometricAtLeastK(D, HD, ord + bonus, k);
  }

  // Regime 2: Ordinary draws fit in draw pile, reshuffle occurs at/during bonus draws (ord <= D < ord + bonus)
  const D1 = D - ord;
  const C1 = C + ord;
  const b2 = Math.min(bonus - D1, C1);
  const denomOrd = combinations(D, ord);
  const denomPost = combinations(C1, b2);
  const totalDenom = denomOrd * denomPost;
  if (totalDenom <= 0n) return { numerator: 0, denominator: 1 };

  const minI = Math.max(0, ord - (D - HD));
  const maxI = Math.min(ord, HD);
  let totalNum = 0n;
  for (let i = minI; i <= maxI; i += 1) {
    const waysOrd = combinations(HD, i) * combinations(D - HD, ord - i);
    const hc1 = HC + i;
    const needPost = Math.max(0, k - HD);
    const minJ = Math.max(needPost, b2 - (C1 - hc1));
    const maxJ = Math.min(b2, hc1);
    let waysPost = 0n;
    for (let j = minJ; j <= maxJ; j += 1) {
      waysPost += combinations(hc1, j) * combinations(C1 - hc1, b2 - j);
    }
    totalNum += waysOrd * waysPost;
  }
  return exactFraction(totalNum, totalDenom);
}

/**
 * Canonical Province active-defender normalizer:
 * - Filters out disabled/ineligible IDs.
 * - Orders active operatives before active summoned sovereigns.
 * - Falls back to `[firstEligibleOperative]` (or `[firstEligibleSovereign]`) when requested list has no active defenders.
 */
export function normalizeProvinceActiveDefenders(
  requestedIds: readonly EntityId[],
  eligibleOperativeIds: readonly EntityId[],
  eligibleSovereignIds: readonly EntityId[] = [],
): readonly EntityId[] {
  const opSet = new Set(eligibleOperativeIds);
  const sovSet = new Set(eligibleSovereignIds);
  const seen = new Set<EntityId>();
  const ops: EntityId[] = [];
  const sovs: EntityId[] = [];
  for (const id of requestedIds) {
    if (seen.has(id)) continue;
    if (opSet.has(id)) {
      seen.add(id);
      ops.push(id);
    } else if (sovSet.has(id)) {
      seen.add(id);
      sovs.push(id);
    }
  }
  if (ops.length > 0 || sovs.length > 0) {
    return Object.freeze([...ops, ...sovs]);
  }
  if (eligibleOperativeIds.length > 0) {
    return Object.freeze([eligibleOperativeIds[0]!]);
  }
  if (eligibleSovereignIds.length > 0) {
    return Object.freeze([eligibleSovereignIds[0]!]);
  }
  return Object.freeze([]);
}

export interface CreatureGroupStatDefender {
  readonly id: EntityId;
  readonly disabled?: boolean;
  readonly wounds: number;
  readonly characterDef: CharacterDef;
  readonly statModifiers: readonly (CombatStatModifier & {
    readonly includeBoostableTraits?: boolean;
    readonly appliesTo?: "owner" | "owner_force";
  })[];
  readonly context?: Partial<ObservedConditionContext>;
}

export type CreatureMaxGroupStatResult =
  | { readonly exact: true; readonly maxStat: number }
  | {
      readonly exact: false;
      readonly minStat: number;
      readonly maxStat: number;
      readonly reason: "hidden_trait_condition";
    };

/**
 * Pure browser-safe evaluator for `creature.strengthReducedByGroupStat`:
 * includes effective operative stats (including modifier-only stats like `wound_reduction`/`hiding`),
 * authored passive traits via `evaluateOperativeTraits`, and excludes disabled defenders & mismatched sides/modes.
 */
export function resolveCreatureMaxGroupStat(
  statKey: StatKey,
  defenders: readonly CreatureGroupStatDefender[],
  options: {
    readonly tier: RulesTier;
    readonly role: Role;
    readonly combatMode?: CombatMode;
    readonly conditionContext?: Partial<ObservedConditionContext>;
  },
): CreatureMaxGroupStatResult {
  let minBest = 0;
  let maxBest = 0;
  let hasHidden = false;

  for (const def of defenders) {
    if (def.disabled) continue;
    const baseAndMods = getEffectiveOperativeStat(
      { wounds: def.wounds, activeModifiers: def.statModifiers },
      def.characterDef,
      statKey,
      {
        combatSide: "defender",
        ...(options.combatMode !== undefined ? { combatMode: options.combatMode } : {}),
      },
    );

    const traitRes = evaluateOperativeTraits({
      role: options.role,
      ...options.conditionContext,
      ...def.context,
      tier: options.tier,
      trigger: "passive",
      stat: statKey,
      combatSide: "defender",
      ...(options.combatMode !== undefined ? { combatMode: options.combatMode } : {}),
      participants: [
        {
          id: def.id,
          ...(def.characterDef.traits !== undefined ? { traits: def.characterDef.traits } : {}),
          activeModifiers: def.statModifiers,
          baseStat: baseAndMods,
          ...(def.context !== undefined ? { context: def.context } : {}),
        },
      ],
    });

    const minVal = Math.max(0, baseAndMods + traitRes.delta);
    let maxVal = minVal;
    if (!traitRes.exact) {
      hasHidden = true;
      // Compute upper bound assuming all unknown conditional traits on this stat apply
      let unknownUpperDelta = 0;
      for (const trait of def.characterDef.traits ?? []) {
        if (trait.trigger !== "passive" || trait.when === undefined) continue;
        for (const eff of trait.effects) {
          if (eff.kind !== "modify_stat" || eff.stat !== statKey) continue;
          if (eff.combatSide !== undefined && eff.combatSide !== "any" && eff.combatSide !== "defender") {
            continue;
          }
          if (
            eff.combatModeFilter !== undefined &&
            eff.combatModeFilter !== "any" &&
            options.combatMode !== undefined &&
            eff.combatModeFilter !== options.combatMode
          ) {
            continue;
          }
          if (eff.delta > 0) unknownUpperDelta += eff.delta;
        }
      }
      maxVal = Math.max(minVal, baseAndMods + traitRes.delta + unknownUpperDelta);
    }

    if (minVal > minBest) minBest = minVal;
    if (maxVal > maxBest) maxBest = maxVal;
  }

  if (hasHidden && maxBest > minBest) {
    return { exact: false, minStat: minBest, maxStat: maxBest, reason: "hidden_trait_condition" };
  }
  return { exact: true, maxStat: minBest };
}

export interface SubstituteEligibilityInput {
  readonly role: Role;
  readonly operatives: readonly { readonly role: Role; readonly lane: string; readonly isSubstitute?: boolean }[];
  readonly totalEliminated: number;
  readonly retiredSubstituteCount: number;
  readonly caps?: { readonly maxTotalOperatives: number; readonly maxConcurrentSubstitutes: number };
}

export function canRecruitSubstitute(input: SubstituteEligibilityInput): boolean {
  const living = input.operatives.filter(o => o.role === input.role && o.lane !== "eliminated");
  const concurrent = living.filter(o => o.isSubstitute).length;
  const caps = input.caps ?? (input.role === "insurgent"
    ? { maxTotalOperatives: 20, maxConcurrentSubstitutes: 5 }
    : { maxTotalOperatives: 12, maxConcurrentSubstitutes: 3 });
  return input.totalEliminated > concurrent + input.retiredSubstituteCount &&
    living.length < caps.maxTotalOperatives && concurrent < caps.maxConcurrentSubstitutes;
}
