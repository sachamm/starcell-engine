/**
 * Pure, browser-safe & AI/UI-safe Tier 2 / Milestone 2A queries (RULES_SPEC_T2 §5.1).
 *
 * Implements all 11 Tier 2 / M2A queries without importing authoritative `GameState`,
 * host RNG, `engine/rules/province/**`, `engine/rules/hq/**`, or any `node:*` module.
 */

import type { SpaceRouteDef, StarSystemDef } from "../../core/campaign.js";
import type { Preview } from "../../core/client.js";
import type { HqMode } from "../../core/config.js";
import type {
  EntityId,
  EnvironId,
  LoyaltyLevel,
  PlanetControlState,
  PlanetId,
  Role,
  SystemId,
  UnitId,
} from "../../core/ids.js";
import {
  clampLoyalty,
  clampMilitaryColumn,
  fractionToPercentage,
  isLoyaltyLocked,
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
  readonly leaderNavigationBonus?: number;
  readonly exceptionalMovementModifier?: number;
  readonly isIndependentPersonalTransport?: boolean;
}

export interface HyperjumpPreview {
  readonly reachable: boolean;
  readonly path: readonly SystemId[];
  readonly totalDifficulty: number;
  readonly effectiveNavigation: number;
  readonly arrivalProbability: Fraction;
  readonly minorDriftProbability: Fraction;
  readonly deepDriftProbability: Fraction;
  readonly breakdown: CheckBreakdown;
}

function shortestWeightedRoute(
  systems: readonly StarSystemDef[],
  fromSystemId: SystemId,
  toSystemId: SystemId,
): { readonly reachable: boolean; readonly path: readonly SystemId[]; readonly totalDifficulty: number } {
  const order = new Map<SystemId, number>();
  const routes = new Map<SystemId, readonly SpaceRouteDef[]>();
  systems.forEach((s, idx) => {
    order.set(s.id, idx);
    routes.set(s.id, s.spaceRoutes ?? []);
  });
  if (!order.has(fromSystemId) || !order.has(toSystemId)) {
    return { reachable: false, path: [], totalDifficulty: Infinity };
  }
  if (fromSystemId === toSystemId) {
    return { reachable: true, path: [fromSystemId], totalDifficulty: 0 };
  }
  const dist = new Map<SystemId, number>([[fromSystemId, 0]]);
  const prev = new Map<SystemId, SystemId>();
  const visited = new Set<SystemId>();
  while (true) {
    let best: SystemId | null = null;
    let bestCost = Infinity;
    let bestOrd = Infinity;
    for (const [id, c] of dist.entries()) {
      if (visited.has(id)) continue;
      const o = order.get(id) ?? Infinity;
      if (c < bestCost || (c === bestCost && o < bestOrd)) {
        best = id;
        bestCost = c;
        bestOrd = o;
      }
    }
    if (best === null || best === toSystemId) break;
    visited.add(best);
    for (const edge of routes.get(best) ?? []) {
      if (visited.has(edge.toSystemId)) continue;
      const w = Math.max(0, edge.jumpDistance + (edge.hazardModifier ?? 0));
      const next = bestCost + w;
      if (next < (dist.get(edge.toSystemId) ?? Infinity)) {
        dist.set(edge.toSystemId, next);
        prev.set(edge.toSystemId, best);
      }
    }
  }
  if (!dist.has(toSystemId)) {
    return { reachable: false, path: [], totalDifficulty: Infinity };
  }
  const path: SystemId[] = [];
  let cur: SystemId | undefined = toSystemId;
  while (cur !== undefined) {
    path.push(cur);
    cur = prev.get(cur);
  }
  path.reverse();
  return { reachable: true, path, totalDifficulty: dist.get(toSystemId) ?? 0 };
}

export function previewHyperjump(input: HyperjumpPreviewInput): Preview<HyperjumpPreview> {
  if (input.stackNavigationRatings.length === 0) {
    return { kind: "unknown", reason: "incomplete_draft" };
  }
  const route = shortestWeightedRoute(input.systems, input.fromSystemId, input.toSystemId);
  if (!route.reachable) {
    return { kind: "unknown", reason: "not_applicable" };
  }
  const minNav = Math.min(...input.stackNavigationRatings);
  const sizePenalty = input.isIndependentPersonalTransport
    ? 0
    : Math.floor(Math.max(0, input.stackNavigationRatings.length - 3) / 4);
  const leaderBonus = input.leaderNavigationBonus ?? 0;
  const exMod = input.exceptionalMovementModifier ?? 0;
  const effectiveNavigation = minNav - sizePenalty + leaderBonus + exMod;
  const margin = effectiveNavigation - route.totalDifficulty;
  const cleanMax = Math.max(0, Math.min(6, 3 + margin));
  const minorMax = Math.max(cleanMax, Math.min(6, cleanMax + 2));

  const arrivalProbability = makeFraction(cleanMax, 6);
  const minorDriftProbability = makeFraction(minorMax - cleanMax, 6);
  const deepDriftProbability = makeFraction(6 - minorMax, 6);

  const terms: Term[] = [
    { label: "Minimum stack navigation", delta: minNav },
    { label: "Route difficulty (jump + hazard)", delta: -route.totalDifficulty },
  ];
  if (sizePenalty > 0) terms.push({ label: "Stack size penalty", delta: -sizePenalty });
  if (leaderBonus !== 0) terms.push({ label: "Leader navigation bonus", delta: leaderBonus });
  if (exMod !== 0) terms.push({ label: "Exceptional movement modifier", delta: exMod });

  return {
    kind: "exact",
    value: Object.freeze({
      reachable: true,
      path: Object.freeze(route.path),
      totalDifficulty: route.totalDifficulty,
      effectiveNavigation,
      arrivalProbability,
      minorDriftProbability,
      deepDriftProbability,
      breakdown: Object.freeze({
        title: "Hyperjump Navigation Check",
        baseLabel: `${input.fromSystemId} -> ${input.toSystemId}`,
        terms: Object.freeze(terms),
        finalColumnOrTarget: `Arrive <= ${cleanMax}, Minor Drift <= ${minorMax}, Deep Drift > ${minorMax}`,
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
  } else if (input.eligibleInterceptorUnitIds.length === 0) {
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

// --- 3. previewSpaceCombat ---

export interface SpaceCombatPreviewInput {
  readonly attackerSpaceStrength: number;
  readonly defenderSpaceStrength: number;
  readonly attackerSpaceLeadership: number;
  readonly defenderSpaceLeadership: number;
  readonly attackerPosture?: "standard" | "press" | "evasive" | "withdraw";
  readonly defenderPosture?: "standard" | "press" | "evasive" | "withdraw";
  readonly extraColumnShift?: number;
  readonly concealedEnemyUnits?: boolean;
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
  if (input.attackerSpaceStrength <= 0 || input.defenderSpaceStrength <= 0) {
    return { kind: "unknown", reason: "incomplete_draft" };
  }

  const baseCol = militaryOddsBaseColumn(input.attackerSpaceStrength, input.defenderSpaceStrength);
  const terms: Term[] = [];
  let shift = 0;

  const leadDiff = input.attackerSpaceLeadership - input.defenderSpaceLeadership;
  if (leadDiff !== 0) {
    shift += leadDiff;
    terms.push({ label: "Space leadership differential", delta: leadDiff });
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

  const finalCol = clampMilitaryColumn(baseCol + shift);
  const atkLosses = MILITARY_CRT.map((row) => row[finalCol]![0]);
  const defLosses = MILITARY_CRT.map((row) => row[finalCol]![1]);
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
        baseLabel: `${input.attackerSpaceStrength}:${input.defenderSpaceStrength} (${MILITARY_COLUMN_LABELS[baseCol]!})`,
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
  readonly firerStrength: number;
  readonly targetStrength: number;
  readonly extraColumnShift?: number;
}

export interface RakingFirePreview {
  readonly breakdown: CheckBreakdown;
  readonly finalColumnKey: string;
  readonly targetLossRange: readonly [number, number];
  readonly firerLossRange: readonly [0, 0];
  readonly survivorsContinueMovement: true;
}

export function previewRakingFire(input: RakingFirePreviewInput): Preview<RakingFirePreview> {
  if (input.firerStrength <= 0 || input.targetStrength <= 0) {
    return { kind: "unknown", reason: "incomplete_draft" };
  }
  const baseCol = militaryOddsBaseColumn(input.firerStrength, input.targetStrength);
  const finalCol = clampMilitaryColumn(baseCol + (input.extraColumnShift ?? 0));
  const targetLosses = MILITARY_CRT.map((row) => row[finalCol]![1]);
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
        baseLabel: `${input.firerStrength}:${input.targetStrength} (${MILITARY_COLUMN_LABELS[baseCol]!})`,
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
  readonly moverSelectsBlockedUnits: true;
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
      moverSelectsBlockedUnits: true,
      breakdown: Object.freeze({
        title: "Orbital Surface Landing & 1-for-1 Blockade",
        baseLabel: `${distinctIds.length} landing unit(s)`,
        terms: Object.freeze([
          { label: "Opposing orbital blockers (1-for-1)", delta: -requiredBlockedCount },
        ]),
        finalColumnOrTarget: `${guaranteedLandedCount} land, ${requiredBlockedCount} blocked (mover chooses)`,
        notes: Object.freeze([
          "Mover selects which units are blocked under 1-for-1 orbital blockade.",
        ]),
      }),
    }),
  };
}

// --- 6. previewDeterminedAssault ---

export interface DeterminedAssaultPreviewInput {
  readonly declarerRole: Role;
  readonly attackerRole: Role;
  readonly attackingUnitStrengths: readonly number[];
  readonly defenderStrength: number;
  readonly targetIsPdb: boolean;
  readonly leaderDifferential?: number;
  readonly extraColumnShift?: number;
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
  } else if (input.attackingUnitStrengths.some((s) => s < 3)) {
    eligible = false;
    ineligibilityReason = "Every participating attacking unit must have strength >= 3.";
  }

  if (!eligible || input.defenderStrength <= 0) {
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

  const attackerStrength = input.attackingUnitStrengths.reduce((a, b) => a + b, 0);
  const baseCol = militaryOddsBaseColumn(attackerStrength, input.defenderStrength);
  const lead = input.leaderDifferential ?? 0;
  const extra = input.extraColumnShift ?? 0;
  const finalCol = clampMilitaryColumn(baseCol + 2 + lead + extra);
  const atkLosses = MILITARY_CRT.map((row) => row[finalCol]![0] * 2);
  const defLosses = MILITARY_CRT.map((row) => row[finalCol]![1] * 2);

  const terms: Term[] = [{ label: "Determined Assault favorable shift", delta: 2 }];
  if (lead !== 0) terms.push({ label: "Leadership differential", delta: lead });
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
        title: "Determined Assault (+2 Shift, 2x Losses Both Sides)",
        baseLabel: `${attackerStrength}:${input.defenderStrength} (${MILITARY_COLUMN_LABELS[baseCol]!})`,
        terms: Object.freeze(terms),
        finalColumnOrTarget: MILITARY_COLUMN_LABELS[finalCol]!,
        notes: Object.freeze([
          "All participating attacking units have strength >= 3; PDB targets excluded; losses doubled for BOTH sides.",
        ]),
      }),
    }),
  };
}

// --- 7. previewDominoCascade ---

export interface DominoPreviewPlanet {
  readonly planetId: PlanetId;
  readonly loyalty: LoyaltyLevel;
  readonly controlState: PlanetControlState;
  readonly isProvincialCapital: boolean;
  readonly starFaringPopulations: readonly EntityId[];
}

export interface DominoCascadePreviewInput {
  readonly family:
    | "diplomacy_or_coup_shift_gte_2"
    | "rebellion_start_or_stop"
    | "insurgent_control_acquired";
  readonly sourcePlanetId: PlanetId;
  readonly direction: "toward_insurgent" | "toward_hegemony";
  readonly shiftMagnitude?: number;
  readonly planets: readonly DominoPreviewPlanet[];
  readonly populationHomeworlds: Readonly<Record<EntityId, readonly PlanetId[]>>;
}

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

  const source = input.planets.find((p) => p.planetId === input.sourcePlanetId);
  if (source === undefined || source.starFaringPopulations.length === 0) {
    return { kind: "unknown", reason: "not_applicable" };
  }
  const sourcePops = new Set<EntityId>(source.starFaringPopulations);
  const sign = input.direction === "toward_insurgent" ? -1 : 1;
  const affected: {
    readonly planetId: PlanetId;
    readonly beforeLoyalty: LoyaltyLevel;
    readonly afterLoyalty: LoyaltyLevel;
    readonly sharedPopulations: readonly EntityId[];
  }[] = [];
  const protectedIds: PlanetId[] = [];
  const seen = new Set<PlanetId>([source.planetId]);

  for (const p of input.planets) {
    if (seen.has(p.planetId)) continue;
    const shared = p.starFaringPopulations.filter((pop) => sourcePops.has(pop));
    if (shared.length === 0) continue;
    if (p.isProvincialCapital || isLoyaltyLocked(p.controlState)) {
      protectedIds.push(p.planetId);
      continue;
    }
    const qualifying = shared.filter((pop) => {
      const hws = Object.hasOwn(input.populationHomeworlds, pop)
        ? (input.populationHomeworlds[pop] ?? [])
        : [];
      return !(hws.includes(p.planetId) && !hws.includes(source.planetId));
    });
    if (qualifying.length === 0) {
      protectedIds.push(p.planetId);
      continue;
    }
    const afterLoyalty = clampLoyalty(p.loyalty + sign);
    if (afterLoyalty === p.loyalty) continue;
    seen.add(p.planetId);
    affected.push(
      Object.freeze({
        planetId: p.planetId,
        beforeLoyalty: p.loyalty,
        afterLoyalty,
        sharedPopulations: Object.freeze(qualifying),
      }),
    );
  }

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
  if (!input.damaged || input.nonRepairable) {
    const reason = !input.damaged ? "Item is not damaged." : "Item is non-repairable.";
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
  const eliteBonus = input.repairerIsElite ? 1 : 0;
  const traitBonus = input.traitBonus ?? 0;
  const targetNumber = Math.max(0, Math.min(6, baseStat + eliteBonus + traitBonus));
  const successProbability = makeFraction(targetNumber, 6);

  const terms: Term[] = [{ label: `Repairer ${checkStat}`, delta: baseStat }];
  if (eliteBonus > 0) terms.push({ label: "Elite repairer bonus", delta: eliteBonus });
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
        finalColumnOrTarget: `Roll <= ${targetNumber} on d6`,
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
  const cost = input.tier === "province" ? 2 : 4;
  const currencyLabel = input.tier === "province" ? "FP" : "RP";
  const cooldownOnSuccessPlayerTurns =
    input.hqRelocationCooldownPlayerTurns ?? (input.tier === "province" ? 4 : 8);
  const cooldownOnInterruptPlayerTurns =
    input.hqRelocationInterruptionCooldownPlayerTurns ?? (input.tier === "province" ? 2 : 4);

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

export interface HqDisclosurePreviewInput {
  readonly viewerRole: Role;
  readonly hqMode: HqMode;
  readonly wasPreviouslyRevealed: boolean;
  readonly departureDetected: boolean;
  readonly arrivalDetected: boolean;
  readonly destinationRecheckPassed: boolean;
}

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
  // Exact 2x4 disclosure matrix preview uses private `wasPreviouslyRevealed` — Insurgent-only
  if (input.viewerRole !== "insurgent" || input.hqMode !== "relocatable_extension") {
    return { kind: "unknown", reason: "unrevealed_target_state" };
  }

  if (!input.destinationRecheckPassed) {
    return {
      kind: "exact",
      value: Object.freeze({
        resultingHqRevealed: input.wasPreviouslyRevealed,
        silentClearBeforeVictory: false,
        emitsDepartureSighting: input.departureDetected,
        emitsArrivalSighting: false,
        appendsImmutableConfirmation: false,
        summary: "Failed destination recheck: HQ stays at origin, no arrival roll, no destination confirmation.",
        breakdown: Object.freeze({
          title: "HQ Relocation Disclosure Outcome",
          baseLabel: "Destination recheck failed",
          terms: Object.freeze([]),
          finalColumnOrTarget: input.wasPreviouslyRevealed ? "Remains revealed at origin" : "Remains unrevealed at origin",
          notes: Object.freeze(["Cost non-refundable; interruption cooldown applies."]),
        }),
      }),
    };
  }

  const anyDetected = input.departureDetected || input.arrivalDetected;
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
      emitsDepartureSighting: input.departureDetected,
      emitsArrivalSighting: input.arrivalDetected,
      appendsImmutableConfirmation,
      summary,
      breakdown: Object.freeze({
        title: "HQ Relocation Disclosure (2x4 Matrix)",
        baseLabel: input.wasPreviouslyRevealed ? "Previously revealed" : "Previously unrevealed",
        terms: Object.freeze([
          { label: "Departure detected", delta: input.departureDetected ? "Yes" : "No" },
          { label: "Arrival detected", delta: input.arrivalDetected ? "Yes" : "No" },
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
  readonly mode: "character" | "military";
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
  const concealmentMod = input.hqConcealmentModifier ?? 2;
  const effectiveHiding = input.environHidingCapacity + concealmentMod;
  const effectiveSearchValue = input.rawSearchStrength + input.environSearchModifier;
  const lookup = lookupSearchTable(effectiveSearchValue, effectiveHiding);
  const foundProb = lookup.foundProbability;
  const consumesRng = lookup.consumesRng;
  const targetLabel =
    lookup.cell === null
      ? "Impossible (0/6)"
      : lookup.cell === "found"
        ? "Auto-Found (6/6)"
        : `Roll <= ${lookup.cell} on d6`;

  return {
    kind: "exact",
    value: Object.freeze({
      legalPublicly: true,
      effectiveHiding,
      effectiveSearchValue,
      foundProbabilityIfPresent: foundProb,
      consumesRng,
      breakdown: Object.freeze({
        title: "HQ Sweep Odds (Public)",
        baseLabel: `${input.environId} (${input.mode} search)`,
        terms: Object.freeze([
          { label: "Raw search strength", delta: input.rawSearchStrength },
          { label: "Environ search modifier", delta: input.environSearchModifier },
          { label: "Environ hiding capacity", delta: input.environHidingCapacity },
          { label: "HQ concealment modifier", delta: concealmentMod },
        ]),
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
    }),
  };
}
