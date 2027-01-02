import { resolveEffectiveMissionMinLetters } from "../../rules/queries/tables.js";
import type {
  Preview,
  PublicReason,
  Role,
} from "../../core/client.js";
import type { ObservedOperative } from "../../core/projection/types.js";
import type {
  CheckBreakdown,
  ContinueMissionPreview,
  DetectionOddsPreview,
  ExposurePreview,
  Fraction,
  HealingExplanation,
  ItemUsePreview,
  MilitaryCombatPreview,
  MissionSummaryPreview,
  OperativeCombatRoundPreview,
  PlanetControlExplanation,
  SearchOddsPreview,
} from "../../rules/queries/types.js";

/**
 * Shared 5-part odds card & rule-clarity view-model formatters (v5 §5.2).
 * Pure simulation-isolated TypeScript (compiles under tsconfig.sim.json).
 */

export type OutcomeTone = "insurgent" | "hegemony" | "alert" | "neutral" | "ready" | "muted";

export interface OutcomeBarSegment {
  readonly label: string;
  readonly percentage: number;
  readonly fractionText: string;
  readonly isZero: boolean;
  readonly exactNumerator?: string;
  readonly tone: OutcomeTone;
}

export interface OddsCardWorkingStep {
  readonly label: string;
  readonly deltaText: string;
  readonly privateToViewer: boolean;
}

// The existing assignment console still authors its own estimated ready/miss pair.
// Keep that input isolated from the strictly typed query-produced segments.
type AssignmentEstimate = Omit<OutcomeBarSegment, "tone" | "isZero"> & {
  readonly tone: "ready" | "muted";
  readonly isZero?: never;
};

export interface OddsCardModel<Segment extends OutcomeBarSegment | AssignmentEstimate = OutcomeBarSegment | AssignmentEstimate> {
  readonly outcomeBar: {
    readonly label: string;
    readonly percentage: number | null;
    readonly fractionText: string | null;
    readonly segments: readonly Segment[];
  };
  readonly consequences: readonly string[];
  readonly working: {
    readonly title: string;
    readonly baseLabel: string;
    readonly orderedSteps: readonly OddsCardWorkingStep[];
    readonly finalTarget: string;
    readonly notes: readonly string[];
  };
  readonly knowledge: {
    readonly tier: "exact" | "bounded" | "unknown";
    readonly label: string;
    readonly reason: PublicReason | null;
    readonly hasPersonalPrivateItems: boolean;
    readonly personalVisibilityBadge: "Only you can see this" | null;
  };
  readonly commitAction: {
    readonly label: string;
    readonly enabled: boolean;
    readonly disabledReason: string | null;
  };
}

export interface PlanetControlLifecycleStep {
  readonly id: "hegemony_controlled" | "rebellion" | "insurgent_controlled" | "rebellion_stopped";
  readonly label: string;
  readonly active: boolean;
}

export interface PlanetControlLifecycleViewModel {
  readonly steps: readonly PlanetControlLifecycleStep[];
  readonly controlledNowLabel: string;
  readonly loyaltyLabel: string;
  readonly loyaltyLocked: boolean;
  readonly nextTransitionChecklist: readonly string[];
  readonly nextBaseRepairParityLabel: string;
  readonly rebellionYieldLabel: string;
  readonly estimatedRebellionYieldFp: number;
}

export interface HealingReadinessBadge {
  readonly label: "Heals if idle" | "Acted: won't heal" | "Healthy" | "Active healing ready";
  readonly warnsOnAct: boolean;
  readonly reason: string;
}

export interface OperativeLaneSplit {
  readonly withMilitary: readonly ObservedOperative[];
  readonly missionReady: readonly ObservedOperative[];
  readonly prisoners: readonly ObservedOperative[];
}

function components(f: Fraction) {
  return [BigInt(f.exactNumerator ?? f.numerator), BigInt(f.exactDenominator ?? f.denominator)] as const;
}

export function formatFraction(fraction: Fraction): Omit<OutcomeBarSegment, "label" | "tone"> {
  const [n, d] = components(fraction);
  const { exactNumerator } = fraction;
  return {
    percentage: d <= 0n ? 0 : Number((100n * (n < 0n ? 0n : n > d ? d : n) + d / 2n) / d),
    fractionText: d <= 0n ? "0/0" : `${n}/${d}`,
    isZero: exactNumerator !== undefined ? exactNumerator === "0" : fraction.numerator === 0,
    ...(exactNumerator !== undefined ? { exactNumerator } : {}),
  };
}

function percent(f: ReturnType<typeof formatFraction>): string {
  return !f.isZero && f.percentage === 0 ? "<1%" : `${f.percentage}%`;
}

/** Preserve exact labels while preventing independent rounding from overflowing a shared track. */
function outcomeSegments(segments: OutcomeBarSegment[]): OutcomeBarSegment[] {
  const total = segments.reduce((sum, s) => sum + s.percentage, 0);
  if (total <= 100) return segments;
  const largest = segments.reduce((a, b) => a.percentage >= b.percentage ? a : b);
  return segments.map(s => s === largest ? { ...s, percentage: s.percentage - (total - 100) } : s);
}

export function formatLoyaltyLevel(loyalty: number | null): string {
  if (loyalty === null) {
    return "Locked";
  }
  switch (loyalty) {
    case 2:
      return "Patriotic (+2)";
    case 1:
      return "Loyal (+1)";
    case 0:
      return "Neutral (0)";
    case -1:
      return "Dissent (-1)";
    case -2:
      return "Unrest (-2)";
    default:
      return `Loyalty (${loyalty})`;
  }
}

/**
 * Exact conditional Start Rebellion copy branches required by v5 §5.2.
 */
export function formatContinueMissionCopy(preview: ContinueMissionPreview): string {
  const shortBy = Math.max(0, preview.stepsToUnrest - preview.bankedShift);
  if (shortBy === 0) {
    if (preview.drawsRemainingForRebellion > 0) {
      return "Bank now to unlock Start Rebellion. Continuing keeps it locked for now.";
    }
    return "Bank now to reach Unrest (no draws left to complete Start Rebellion this turn).";
  }
  if (preview.otherUnlockersRemaining) {
    return `Still ${shortBy} step(s) short. Coup/Diplomacy could finish the unlock.`;
  }
  return `Banking now leaves loyalty ${shortBy} step(s) short. Start Rebellion will stay locked.`;
}

export function formatStartRebellionAssignmentHint(stepsToUnrest: number): string {
  return `Unlocks when banked Diplomacy/Coup shifts reach Unrest (${stepsToUnrest} needed)`;
}

export function formatWastedRebellionDrawLog(loyaltyLabel: string): string {
  return `R drawn, not counted: loyalty was ${loyaltyLabel}`;
}

/**
 * Exact ordered shield math readout required by v5 §5.2:
 * e.g. `Table 3 → shield −1 = 2 → firefight ×2 = 4`.
 */
export function formatOrderedShieldMath(
  tableWounds: number,
  shieldReduction: number,
  firefight: boolean,
): string {
  const afterShield = Math.max(0, tableWounds - shieldReduction);
  const finalWounds = firefight ? afterShield * 2 : afterShield;
  const parts: string[] = [`Table ${tableWounds}`];
  if (shieldReduction > 0) {
    parts.push(`shield −${shieldReduction} = ${afterShield}`);
  }
  if (firefight) {
    parts.push(`firefight ×2 = ${finalWounds}`);
  }
  return parts.join(" → ");
}

export function formatPlanetControlLifecycle(
  explanation: PlanetControlExplanation,
  popularSurgeActive = false,
  tier: string = "star_system",
): PlanetControlLifecycleViewModel {
  const steps: readonly PlanetControlLifecycleStep[] = [
    {
      id: "hegemony_controlled",
      label: "Hegemony",
      active: explanation.controlState === "hegemony_controlled",
    },
    {
      id: "rebellion",
      label: "Rebellion",
      active: explanation.controlState === "rebellion",
    },
    {
      id: "insurgent_controlled",
      label: "Insurgent",
      active: explanation.controlState === "insurgent_controlled",
    },
    {
      id: "rebellion_stopped",
      label: "Rebellion Stopped",
      active: explanation.controlState === "rebellion_stopped",
    },
  ];

  const controllerName =
    explanation.actualController === "insurgent"
      ? "Insurgent"
      : explanation.actualController === "hegemony"
        ? "Hegemony"
        : "Neither";

  const parityLabel = tier === "province" ? "Spend FP to upgrade the planetary defense base" :
    explanation.nextBaseRepairParity === "odd"
      ? "Odd Game Turns (Insurgent)"
      : explanation.nextBaseRepairParity === "even"
        ? "Even Game Turns (Hegemony)"
        : "Not eligible for repair";

  const rebellionYieldLabel = popularSurgeActive
    ? `${explanation.estimatedRebellionYieldFp} FP (1× Popular Surge active)`
    : `${explanation.estimatedRebellionYieldFp} FP`;

  return {
    steps,
    controlledNowLabel: `Controlled now by: ${controllerName}`,
    loyaltyLabel: formatLoyaltyLevel(explanation.loyalty),
    loyaltyLocked: explanation.loyaltyLocked,
    nextTransitionChecklist: explanation.nextTransitionRequirements,
    nextBaseRepairParityLabel: parityLabel,
    rebellionYieldLabel,
    estimatedRebellionYieldFp: explanation.estimatedRebellionYieldFp,
  };
}

export function formatHealingReadinessBadge(
  explanation: HealingExplanation,
): HealingReadinessBadge {
  if (explanation.eligibleForNaturalHealing) {
    return {
      label: "Heals if idle",
      warnsOnAct: true,
      reason: explanation.reason,
    };
  }
  if (explanation.eligibleForActiveHealing) {
    return {
      label: "Active healing ready",
      warnsOnAct: false,
      reason: explanation.reason,
    };
  }
  if (explanation.reason.toLowerCase().includes("unwounded") || explanation.reason.toLowerCase().includes("healthy")) {
    return {
      label: "Healthy",
      warnsOnAct: false,
      reason: explanation.reason,
    };
  }
  return {
    label: "Acted: won't heal",
    warnsOnAct: false,
    reason: explanation.reason,
  };
}

export function formatExposureWarnings(exposure: ExposurePreview): readonly string[] {
  const warnings: string[] = [];
  if (exposure.contagionRisk) {
    warnings.push("Contagion risk: joining detected Mission-Ready operatives marks the stack detected.");
  }
  if (exposure.clearsDetected) {
    warnings.push("Surface clear: moving on foot without a transport clears detected status.");
  }
  if (exposure.becomesDetected) {
    warnings.push("Exposure: this action marks participating operatives detected.");
  }
  if (exposure.reactionEligible) {
    warnings.push("Reaction window: opponent may react into this destination environ.");
  }
  for (const note of exposure.notes) {
    warnings.push(note);
  }
  return warnings;
}

export function partitionEnvironOperativeLanes(
  operatives: readonly ObservedOperative[],
): OperativeLaneSplit {
  const withMilitary: ObservedOperative[] = [];
  const missionReady: ObservedOperative[] = [];
  const prisoners: ObservedOperative[] = [];
  for (const op of operatives) {
    if (op.lane === "military_stack") {
      withMilitary.push(op);
    } else if (op.lane === "mission_stack") {
      missionReady.push(op);
    } else if (op.lane === "prisoner") {
      prisoners.push(op);
    }
  }
  return { withMilitary, missionReady, prisoners };
}

function mapBreakdownWorking(breakdown: CheckBreakdown): {
  readonly title: string;
  readonly baseLabel: string;
  readonly orderedSteps: readonly OddsCardWorkingStep[];
  readonly finalTarget: string;
  readonly notes: readonly string[];
  readonly hasPrivateItems: boolean;
} {
  let hasPrivateItems = false;
  const orderedSteps: OddsCardWorkingStep[] = breakdown.terms.map((term) => {
    const isPrivate = term.privateToViewer === true;
    if (isPrivate) {
      hasPrivateItems = true;
    }
    const deltaText =
      typeof term.delta === "number"
        ? term.delta >= 0
          ? `+${term.delta}`
          : `${term.delta}`
        : term.delta;
    return {
      label: term.label,
      deltaText,
      privateToViewer: isPrivate,
    };
  });

  return {
    title: breakdown.title,
    baseLabel: breakdown.baseLabel,
    orderedSteps,
    finalTarget: breakdown.finalColumnOrTarget,
    notes: breakdown.notes,
    hasPrivateItems,
  };
}

function unknownReasonLabel(reason: PublicReason): string {
  switch (reason) {
    case "concealed_enemy_units":
      return "Unknown — concealed enemy units present";
    case "unrevealed_target_state":
      return "Unknown — target state not yet revealed";
    case "incomplete_draft":
      return "Select required options to preview odds";
    case "not_applicable":
      return "No roll required";
  }
}

export function buildUnavailablePreviewCard(
  title: string,
  message: string,
  commitLabel: string,
  enabled = false,
  disabledReason: string | null = null,
): OddsCardModel<OutcomeBarSegment> {
  return {
    outcomeBar: {
      label: message,
      percentage: null,
      fractionText: null,
      segments: [],
    },
    consequences: [message],
    working: {
      title,
      baseLabel: "Preview unavailable until required inputs are selected",
      orderedSteps: [],
      finalTarget: "Unavailable",
      notes: [message],
    },
    knowledge: {
      tier: "unknown",
      label: "Preview unavailable",
      reason: "incomplete_draft",
      hasPersonalPrivateItems: false,
      personalVisibilityBadge: null,
    },
    commitAction: {
      label: commitLabel,
      enabled,
      disabledReason,
    },
  };
}

function buildUnknownCard(
  title: string,
  reason: PublicReason,
  commitLabel: string,
  enabled: boolean,
  disabledReason: string | null,
): OddsCardModel<OutcomeBarSegment> {
  return {
    outcomeBar: {
      label: unknownReasonLabel(reason),
      percentage: null,
      fractionText: null,
      segments: [],
    },
    consequences: [unknownReasonLabel(reason)],
    working: {
      title,
      baseLabel: "Pending observable inputs",
      orderedSteps: [],
      finalTarget: "Unknown",
      notes: [],
    },
    knowledge: {
      tier: "unknown",
      label: "Unknown knowledge",
      reason,
      hasPersonalPrivateItems: false,
      personalVisibilityBadge: null,
    },
    commitAction: {
      label: commitLabel,
      enabled,
      disabledReason,
    },
  };
}

function buildKnowledgeMeta(
  tier: "exact" | "bounded",
  hasPersonalPrivateItems: boolean,
): OddsCardModel["knowledge"] {
  return {
    tier,
    label: tier === "exact" ? "Exact odds" : "Bounded range (concealed enemy info)",
    reason: null,
    hasPersonalPrivateItems,
    personalVisibilityBadge: hasPersonalPrivateItems ? "Only you can see this" : null,
  };
}

export interface ContinueMissionContext {
  readonly role?: Role;
  readonly loyaltyLocked?: boolean;
  readonly missionName?: string;
  readonly accumulatedLetters?: number;
}

function formatBoundedFractionRange(
  a: Fraction,
  b: Fraction,
): {
  readonly pctRangeText: string;
  readonly fractionRangeText: string;
  readonly fullText: string;
} {
  const fa = formatFraction(a);
  const fb = formatFraction(b);
  const [an, ad] = components(a);
  const [bn, bd] = components(b);
  const aVal = an * bd;
  const bVal = bn * ad;
  const lo = aVal <= bVal ? fa : fb;
  const hi = aVal <= bVal ? fb : fa;
  const pctRangeText =
    percent(lo) === percent(hi) ? percent(lo) : `${percent(lo).slice(0, -1)}–${percent(hi)}`;
  const fractionRangeText =
    lo.fractionText === hi.fractionText
      ? lo.fractionText
      : `${lo.fractionText}–${hi.fractionText}`;
  return {
    pctRangeText,
    fractionRangeText,
    fullText: `${pctRangeText} (${fractionRangeText})`,
  };
}

function formatBoundTargetRange(lowerTarget: string, upperTarget: string): string {
  return lowerTarget === upperTarget ? upperTarget : `${lowerTarget} – ${upperTarget}`;
}

function buildBoundedWorking(
  lowerWorking: ReturnType<typeof mapBreakdownWorking>,
  upperWorking: ReturnType<typeof mapBreakdownWorking>,
  extraNotes: readonly string[] = [],
): OddsCardModel["working"] {
  return {
    title: upperWorking.title,
    baseLabel:
      lowerWorking.baseLabel === upperWorking.baseLabel
        ? upperWorking.baseLabel
        : `${lowerWorking.baseLabel} to ${upperWorking.baseLabel}`,
    orderedSteps: upperWorking.orderedSteps,
    finalTarget: formatBoundTargetRange(lowerWorking.finalTarget, upperWorking.finalTarget),
    notes: [
      `Lower bound: ${lowerWorking.finalTarget}`,
      `Upper bound: ${upperWorking.finalTarget}`,
      ...upperWorking.notes,
      ...extraNotes,
    ],
  };
}

export function buildOddsCardFromDetection(
  preview: Preview<DetectionOddsPreview>,
  commitLabel: string,
  enabled = true,
  disabledReason: string | null = null,
): OddsCardModel<OutcomeBarSegment> {
  if (preview.kind === "unknown") {
    return buildUnknownCard("Detection Check", preview.reason, commitLabel, enabled, disabledReason);
  }
  if (preview.kind === "bounded") {
    const lowerWorking = mapBreakdownWorking(preview.lower.breakdown);
    const upperWorking = mapBreakdownWorking(preview.upper.breakdown);
    const uRange = formatBoundedFractionRange(preview.lower.outcomes.U, preview.upper.outcomes.U);
    const dRange = formatBoundedFractionRange(preview.lower.outcomes.D, preview.upper.outcomes.D);
    const ddRange = formatBoundedFractionRange(preview.lower.outcomes.Dd, preview.upper.outcomes.Dd);
    const eRange = formatBoundedFractionRange(preview.lower.outcomes.E, preview.upper.outcomes.E);

    return {
      outcomeBar: {
        label: `Undetected ${uRange.fullText}`,
        percentage: null,
        fractionText: uRange.fractionRangeText,
        segments: [],
      },
      consequences: [
        `Undetected (U): ${uRange.fullText}`,
        `Detected (D): ${dRange.fullText}`,
        `Detected & Damaged (Dd): ${ddRange.fullText}`,
        `Eliminated (E): ${eRange.fullText}`,
      ],
      working: buildBoundedWorking(lowerWorking, upperWorking),
      knowledge: buildKnowledgeMeta(
        "bounded",
        lowerWorking.hasPrivateItems || upperWorking.hasPrivateItems,
      ),
      commitAction: { label: commitLabel, enabled, disabledReason },
    };
  }
  const value = preview.value;
  const working = mapBreakdownWorking(value.breakdown);
  const undetected = formatFraction(value.outcomes.U);
  const detected = formatFraction(value.outcomes.D);
  const damaged = formatFraction(value.outcomes.Dd);
  const eliminated = formatFraction(value.outcomes.E);

  return {
    outcomeBar: {
      label: `Undetected ${percent(undetected)} (${undetected.fractionText})`,
      percentage: undetected.percentage,
      fractionText: undetected.fractionText,
      segments: outcomeSegments([
        { label: "Undetected", ...undetected, tone: "insurgent" },
        { label: "Detected", ...detected, tone: "hegemony" },
        { label: "Damaged", ...damaged, tone: "alert" },
        { label: "Eliminated", ...eliminated, tone: "alert" },
      ]),
    },
    consequences: [
      `Undetected (U): ${percent(undetected)} (${undetected.fractionText})`,
      `Detected (D): ${percent(detected)} (${detected.fractionText})`,
      `Detected & Damaged (Dd): ${percent(damaged)} (${damaged.fractionText})`,
      `Eliminated (E): ${percent(eliminated)} (${eliminated.fractionText})`,
    ],
    working: {
      title: working.title,
      baseLabel: working.baseLabel,
      orderedSteps: working.orderedSteps,
      finalTarget: working.finalTarget,
      notes: working.notes,
    },
    knowledge: buildKnowledgeMeta("exact", working.hasPrivateItems),
    commitAction: { label: commitLabel, enabled, disabledReason },
  };
}

export function buildOddsCardFromSearch(
  preview: Preview<SearchOddsPreview>,
  commitLabel: string,
  enabled = true,
  disabledReason: string | null = null,
): OddsCardModel<OutcomeBarSegment> {
  if (preview.kind === "unknown") {
    return buildUnknownCard("Search Odds", preview.reason, commitLabel, enabled, disabledReason);
  }
  if (preview.kind === "bounded") {
    const lowerWorking = mapBreakdownWorking(preview.lower.breakdown);
    const upperWorking = mapBreakdownWorking(preview.upper.breakdown);
    const foundRange = formatBoundedFractionRange(
      preview.lower.foundProbability,
      preview.upper.foundProbability,
    );
    const consumesRng = preview.lower.consumesRng || preview.upper.consumesRng;

    return {
      outcomeBar: {
        label: `Found ${foundRange.fullText}`,
        percentage: null,
        fractionText: foundRange.fractionRangeText,
        segments: [],
      },
      consequences: [
        consumesRng
          ? `Bounded search odds: target found on ${foundRange.fractionRangeText} (${foundRange.pctRangeText}).`
          : `Automatic bounded result: ${foundRange.fullText} (consumes 0 RNG draws).`,
      ],
      working: buildBoundedWorking(lowerWorking, upperWorking),
      knowledge: buildKnowledgeMeta(
        "bounded",
        lowerWorking.hasPrivateItems || upperWorking.hasPrivateItems,
      ),
      commitAction: { label: commitLabel, enabled, disabledReason },
    };
  }
  const value = preview.value;
  const working = mapBreakdownWorking(value.breakdown);
  const found = formatFraction(value.foundProbability);
  const [n, d] = components(value.foundProbability);
  const missed = formatFraction({
    numerator: 0, denominator: 1,
    exactNumerator: String(d - n), exactDenominator: String(d),
  });

  return {
    outcomeBar: {
      label: `Found ${percent(found)} (${found.fractionText})`,
      percentage: found.percentage,
      fractionText: found.fractionText,
      segments: outcomeSegments([
        { label: "Found", ...found, tone: "alert" },
        { label: "Evaded", ...missed, tone: "insurgent" },
      ]),
    },
    consequences: [
      value.consumesRng
        ? `Target found on ${found.fractionText} (${percent(found)}).`
        : "Automatic result (consumes 0 RNG draws).",
    ],
    working: {
      title: working.title,
      baseLabel: working.baseLabel,
      orderedSteps: working.orderedSteps,
      finalTarget: working.finalTarget,
      notes: working.notes,
    },
    knowledge: buildKnowledgeMeta("exact", working.hasPrivateItems),
    commitAction: { label: commitLabel, enabled, disabledReason },
  };
}

export function buildOddsCardFromMilitaryCombat(
  preview: Preview<MilitaryCombatPreview>,
  commitLabel: string,
  enabled = true,
  disabledReason: string | null = null,
): OddsCardModel<OutcomeBarSegment> {
  if (preview.kind === "unknown") {
    return buildUnknownCard("Military Combat", preview.reason, commitLabel, enabled, disabledReason);
  }
  if (preview.kind === "bounded") {
    const lowerWorking = mapBreakdownWorking(preview.lower.breakdown);
    const upperWorking = mapBreakdownWorking(preview.upper.breakdown);
    const colLabel =
      lowerWorking.finalTarget === upperWorking.finalTarget
        ? `Column ${upperWorking.finalTarget}`
        : `Column ${lowerWorking.finalTarget} – ${upperWorking.finalTarget}`;
    const consequences: string[] = [
      `Lower bound: Attacker ${preview.lower.attackerLossRange[0]}–${preview.lower.attackerLossRange[1]} SP, Defender ${preview.lower.defenderLossRange[0]}–${preview.lower.defenderLossRange[1]} SP`,
      `Upper bound: Attacker ${preview.upper.attackerLossRange[0]}–${preview.upper.attackerLossRange[1]} SP, Defender ${preview.upper.defenderLossRange[0]}–${preview.upper.defenderLossRange[1]} SP`,
    ];
    if (preview.lower.postEliminationSquadRisk || preview.upper.postEliminationSquadRisk) {
      consequences.push(
        "Warning: Total military elimination triggers an immediate Enemy Squad combat interrupt.",
      );
    }

    return {
      outcomeBar: {
        label: colLabel,
        percentage: upperWorking.finalTarget === lowerWorking.finalTarget ? (preview.upper.breakdown.percentage ?? null) : null,
        fractionText:
          preview.upper.breakdown.probability !== undefined &&
          lowerWorking.finalTarget === upperWorking.finalTarget
            ? formatFraction(preview.upper.breakdown.probability).fractionText
            : null,
        segments: [],
      },
      consequences,
      working: {
        title: upperWorking.title,
        baseLabel: `${lowerWorking.baseLabel} to ${upperWorking.baseLabel}`,
        orderedSteps: upperWorking.orderedSteps,
        finalTarget: `${lowerWorking.finalTarget} – ${upperWorking.finalTarget}`,
        notes: [
          `Lower bound column: ${lowerWorking.finalTarget}`,
          `Upper bound column: ${upperWorking.finalTarget}`,
          ...upperWorking.notes,
        ],
      },
      knowledge: buildKnowledgeMeta(
        "bounded",
        lowerWorking.hasPrivateItems || upperWorking.hasPrivateItems,
      ),
      commitAction: { label: commitLabel, enabled, disabledReason },
    };
  }

  const value = preview.value;
  const working = mapBreakdownWorking(value.breakdown);
  const consequences: string[] = [
    `Attacker expected losses: ${value.attackerLossRange[0]}–${value.attackerLossRange[1]} SP`,
    `Defender expected losses: ${value.defenderLossRange[0]}–${value.defenderLossRange[1]} SP`,
  ];
  if (value.postEliminationSquadRisk) {
    consequences.push("Warning: Total military elimination triggers an immediate Enemy Squad combat interrupt.");
  }

  return {
    outcomeBar: {
      label: `Column ${value.breakdown.finalColumnOrTarget}`,
      percentage: value.breakdown.percentage ?? null,
      fractionText:
        value.breakdown.probability !== undefined
          ? formatFraction(value.breakdown.probability).fractionText
          : null,
      segments: [],
    },
    consequences,
    working: {
      title: working.title,
      baseLabel: working.baseLabel,
      orderedSteps: working.orderedSteps,
      finalTarget: working.finalTarget,
      notes: working.notes,
    },
    knowledge: buildKnowledgeMeta("exact", working.hasPrivateItems),
    commitAction: { label: commitLabel, enabled, disabledReason },
  };
}

export function buildOddsCardFromOperativeCombat(
  preview: Preview<OperativeCombatRoundPreview>,
  commitLabel: string,
  enabled = true,
  disabledReason: string | null = null,
): OddsCardModel<OutcomeBarSegment> {
  if (preview.kind === "unknown") {
    return buildUnknownCard("Operative Combat", preview.reason, commitLabel, enabled, disabledReason);
  }
  if (preview.kind === "bounded") {
    const lowerWorking = mapBreakdownWorking(preview.lower.breakdown);
    const upperWorking = mapBreakdownWorking(preview.upper.breakdown);
    const capRange = formatBoundedFractionRange(
      preview.lower.captureProbability,
      preview.upper.captureProbability,
    );
    const targetRange = formatBoundTargetRange(lowerWorking.finalTarget, upperWorking.finalTarget);
    const attMin = Math.min(preview.lower.attackerWoundRange[0], preview.upper.attackerWoundRange[0]);
    const attMax = Math.max(preview.lower.attackerWoundRange[1], preview.upper.attackerWoundRange[1]);
    const defMin = Math.min(preview.lower.defenderWoundRange[0], preview.upper.defenderWoundRange[0]);
    const defMax = Math.max(preview.lower.defenderWoundRange[1], preview.upper.defenderWoundRange[1]);
    const modeLabel =
      preview.upper.mode === "firefight" ? "Firefight (2× wounds)" : "Hand-to-Hand";
    const objLabel = preview.upper.objective === "capture" ? "Capture (−2 cols)" : "Kill";
    const consequences: string[] = [
      `${modeLabel} · ${objLabel}`,
      `Attacker wounds: ${attMin}–${attMax} · Defender wounds: ${defMin}–${defMax}`,
    ];
    if (preview.lower.captureMarkProbability && preview.upper.captureMarkProbability) {
      consequences.push(`Capture mark: ${formatBoundedFractionRange(preview.lower.captureMarkProbability, preview.upper.captureMarkProbability).fullText}`);
    }
    const shieldMath = preview.upper.orderedShieldMath ?? preview.lower.orderedShieldMath;
    if (shieldMath !== null) {
      consequences.push(`Ordered wound math: ${shieldMath}`);
    }
    if (preview.upper.objective === "capture") {
      consequences.push(`Capture chance this round: ${capRange.fullText}`);
    }

    return {
      outcomeBar: {
        label:
          preview.upper.objective === "capture"
            ? `Capture ${capRange.fullText}`
            : `Column ${targetRange}`,
        percentage: null,
        fractionText: preview.upper.objective === "capture" ? capRange.fractionRangeText : null,
        segments: [],
      },
      consequences,
      working: buildBoundedWorking(
        lowerWorking,
        upperWorking,
        shieldMath !== null ? [shieldMath] : [],
      ),
      knowledge: buildKnowledgeMeta(
        "bounded",
        lowerWorking.hasPrivateItems || upperWorking.hasPrivateItems,
      ),
      commitAction: { label: commitLabel, enabled, disabledReason },
    };
  }
  const value = preview.value;
  const working = mapBreakdownWorking(value.breakdown);
  const cap = formatFraction(value.captureProbability);
  const modeLabel = value.mode === "firefight" ? "Firefight (2× wounds)" : "Hand-to-Hand";
  const objLabel = value.objective === "capture" ? "Capture (−2 cols)" : "Kill";
  const consequences: string[] = [
    `${modeLabel} · ${objLabel}`,
    `Attacker wounds: ${value.attackerWoundRange[0]}–${value.attackerWoundRange[1]} · Defender wounds: ${value.defenderWoundRange[0]}–${value.defenderWoundRange[1]}`,
  ];
  if (value.orderedShieldMath !== null) {
    consequences.push(`Ordered wound math: ${value.orderedShieldMath}`);
  }
  if (value.captureMarkProbability) {
    const mark = formatFraction(value.captureMarkProbability);
    consequences.push(`Capture mark: ${percent(mark)} (${mark.fractionText})`);
  }
  if (value.objective === "capture") {
    consequences.push(`Capture chance this round: ${percent(cap)} (${cap.fractionText})`);
  }

  return {
    outcomeBar: {
      label:
        value.objective === "capture"
          ? `Capture ${percent(cap)} (${cap.fractionText})`
          : `Column ${value.breakdown.finalColumnOrTarget}`,
      percentage: value.objective === "capture" ? cap.percentage : (value.breakdown.percentage ?? null),
      fractionText:
        value.objective === "capture"
          ? cap.fractionText
          : value.breakdown.probability !== undefined
            ? formatFraction(value.breakdown.probability).fractionText
            : null,
      segments:
        value.objective === "capture"
          ? [{ label: "Capture", ...cap, tone: "insurgent" }]
          : [],
    },
    consequences,
    working: {
      title: working.title,
      baseLabel: working.baseLabel,
      orderedSteps: working.orderedSteps,
      finalTarget: working.finalTarget,
      notes: value.orderedShieldMath !== null ? [...working.notes, value.orderedShieldMath] : working.notes,
    },
    knowledge: buildKnowledgeMeta("exact", working.hasPrivateItems),
    commitAction: { label: commitLabel, enabled, disabledReason },
  };
}

export function buildOddsCardFromContinueMission(
  preview: Preview<ContinueMissionPreview>,
  commitLabel: string,
  enabled = true,
  disabledReason: string | null = null,
  context?: ContinueMissionContext,
): OddsCardModel<OutcomeBarSegment> {
  if (preview.kind === "unknown") {
    return buildUnknownCard("Mission Banking", preview.reason, commitLabel, enabled, disabledReason);
  }
  const value = preview.kind === "exact" ? preview.value : preview.upper;
  const isUnlockerCode = value.missionCode === "D" || value.missionCode === "C";
  const isInsurgentRole = (context?.role ?? "insurgent") === "insurgent";
  const isLoyaltyUnlocked = context?.loyaltyLocked !== true;
  const showStartRebellionCopy = isUnlockerCode && isInsurgentRole && isLoyaltyUnlocked;

  if (!showStartRebellionCopy) {
    const missionLabel =
      context?.missionName !== undefined && context.missionName.length > 0
        ? `${context.missionName} (${value.missionCode})`
        : `Mission ${value.missionCode}`;
    const hasBoundedShiftDiff =
      preview.kind === "bounded" && preview.lower.bankedShift !== preview.upper.bankedShift;
    const shiftRangeText = hasBoundedShiftDiff
      ? `${Math.min(preview.lower.bankedShift, preview.upper.bankedShift)}–${Math.max(preview.lower.bankedShift, preview.upper.bankedShift)}`
      : `${value.bankedShift}`;
    const letterText =
      context?.accumulatedLetters !== undefined
        ? `${context.accumulatedLetters}`
        : shiftRangeText;
    const consequences: string[] = [
      `Bank now to resolve ${missionLabel} with ${letterText} letter(s), or continue drawing for a higher tier.`,
      ...(hasBoundedShiftDiff && context?.accumulatedLetters !== undefined
        ? [`Estimated shift range: ${shiftRangeText} (bounded by concealed state).`]
        : []),
      context?.loyaltyLocked === true
        ? "Planet loyalty is locked under its current control state."
        : "Continuing risks drawing an abort or counter-event before banking.",
    ];
    return {
      outcomeBar: {
        label: `${missionLabel} — ${letterText} letter(s) banked`,
        percentage: null,
        fractionText: null,
        segments: [],
      },
      consequences,
      working: {
        title: `Continue vs Bank (${missionLabel})`,
        baseLabel: `${letterText} letter(s) accumulated`,
        orderedSteps: [
          { label: "Mission", deltaText: missionLabel, privateToViewer: false },
          { label: "Accumulated letters", deltaText: letterText, privateToViewer: false },
          ...(hasBoundedShiftDiff && context?.accumulatedLetters !== undefined
            ? [{ label: "Estimated shift range", deltaText: shiftRangeText, privateToViewer: false }]
            : []),
          ...(context?.role !== undefined
            ? [
                {
                  label: "Faction",
                  deltaText: context.role === "insurgent" ? "Insurgent" : "Hegemony",
                  privateToViewer: false,
                },
              ]
            : []),
        ],
        finalTarget: `Resolve ${missionLabel} or continue drawing`,
        notes: [],
      },
      knowledge: buildKnowledgeMeta(preview.kind, false),
      commitAction: { label: commitLabel, enabled, disabledReason },
    };
  }

  if (preview.kind === "bounded") {
    const loCopy = formatContinueMissionCopy(preview.lower);
    const hiCopy = formatContinueMissionCopy(preview.upper);
    const minShift = Math.min(preview.lower.bankedShift, preview.upper.bankedShift);
    const maxShift = Math.max(preview.lower.bankedShift, preview.upper.bankedShift);
    const shiftText = minShift === maxShift ? `${minShift}` : `${minShift}–${maxShift}`;
    const minSteps = Math.min(preview.lower.stepsToUnrest, preview.upper.stepsToUnrest);
    const maxSteps = Math.max(preview.lower.stepsToUnrest, preview.upper.stepsToUnrest);
    const stepsText = minSteps === maxSteps ? `${minSteps}` : `${minSteps}–${maxSteps}`;

    return {
      outcomeBar: {
        label: `Mission ${value.missionCode} — Banked Shift ${shiftText} / ${stepsText} to Unrest`,
        percentage: null,
        fractionText: `${shiftText}/${stepsText}`,
        segments: [],
      },
      consequences: loCopy === hiCopy ? [loCopy] : [`Lower bound: ${loCopy}`, `Upper bound: ${hiCopy}`],
      working: {
        title: `Continue vs Bank (${value.missionCode})`,
        baseLabel: `${stepsText} step(s) to Unrest`,
        orderedSteps: [
          { label: "Banked loyalty shift", deltaText: shiftText, privateToViewer: false },
        ],
        finalTarget: loCopy === hiCopy ? loCopy : `${loCopy} / ${hiCopy}`,
        notes: [],
      },
      knowledge: buildKnowledgeMeta("bounded", false),
      commitAction: { label: commitLabel, enabled, disabledReason },
    };
  }

  const conditionalCopy = formatContinueMissionCopy(value);

  return {
    outcomeBar: {
      label: `Mission ${value.missionCode} — Banked Shift ${value.bankedShift} / ${value.stepsToUnrest} to Unrest`,
      percentage:
        value.stepsToUnrest <= 0
          ? 100
          : Math.min(100, Math.round((value.bankedShift / value.stepsToUnrest) * 100)),
      fractionText: `${value.bankedShift}/${Math.max(1, value.stepsToUnrest)}`,
      segments: [],
    },
    consequences: [conditionalCopy, value.summaryNote].filter((line) => line.length > 0),
    working: {
      title: `Continue vs Bank (${value.missionCode})`,
      baseLabel: `${value.stepsToUnrest} step(s) to Unrest`,
      orderedSteps: [
        { label: "Banked loyalty shift", deltaText: `${value.bankedShift}`, privateToViewer: false },
        {
          label: "Remaining draws for Rebellion",
          deltaText: `${value.drawsRemainingForRebellion}`,
          privateToViewer: false,
        },
        {
          label: "Other unlocker active",
          deltaText: value.otherUnlockersRemaining ? "Yes" : "No",
          privateToViewer: false,
        },
      ],
      finalTarget: conditionalCopy,
      notes: [],
    },
    knowledge: buildKnowledgeMeta("exact", false),
    commitAction: { label: commitLabel, enabled, disabledReason },
  };
}

type MissionOdds = MissionSummaryPreview & {
  readonly effectiveRequiredLetters?: number;
  readonly loyalty?: Parameters<typeof resolveEffectiveMissionMinLetters>[1];
  readonly minLetters?: number;
  readonly remainingLetters?: number;
};

export function buildOddsCardFromMissionSummary(
  preview: Preview<MissionOdds>,
  commitLabel: string,
  enabled = true,
  disabledReason: string | null = null,
): OddsCardModel<OutcomeBarSegment> {
  if (preview.kind === "unknown") {
    return buildUnknownCard("Mission Summary", preview.reason, commitLabel, enabled, disabledReason);
  }
  if (preview.kind === "bounded") {
    const lowerWorking = mapBreakdownWorking(preview.lower.breakdown);
    const upperWorking = mapBreakdownWorking(preview.upper.breakdown);
    const minDraws = Math.min(preview.lower.bonusDraws, preview.upper.bonusDraws);
    const maxDraws = Math.max(preview.lower.bonusDraws, preview.upper.bonusDraws);
    const drawsText = minDraws === maxDraws ? `${minDraws}` : `${minDraws}–${maxDraws}`;
    const lowerByLetters = new Map(
      preview.lower.singleLetterProbabilities.map((entry) => [entry.letters, entry.probability]),
    );
    const upperByLetters = new Map(
      preview.upper.singleLetterProbabilities.map((entry) => [entry.letters, entry.probability]),
    );
    const allThresholds = [...new Set([...lowerByLetters.keys(), ...upperByLetters.keys()])].sort(
      (a, b) => a - b,
    );
    const firstThreshold = preview.upper.remainingLetters ?? preview.upper.effectiveRequiredLetters ??
      resolveEffectiveMissionMinLetters({ code: preview.upper.missionCode,
        minLetters: preview.upper.minLetters ?? allThresholds[0] ?? 1 }, preview.upper.loyalty ?? null);
    const firstRange =
      allThresholds.length > 0 || (preview.lower.exactFraction && preview.upper.exactFraction)
        ? formatBoundedFractionRange(
            preview.lower.exactFraction ?? lowerByLetters.get(firstThreshold) ?? { numerator: 0, denominator: 1 },
            preview.upper.exactFraction ?? upperByLetters.get(firstThreshold) ?? { numerator: 0, denominator: 1 },
          )
        : null;

    const consequences: string[] = [`Bonus draws: ${drawsText}`];
    for (const letters of allThresholds) {
      const loProb = lowerByLetters.get(letters) ?? { numerator: 0, denominator: 1 };
      const hiProb = upperByLetters.get(letters) ?? { numerator: 0, denominator: 1 };
      const r = formatBoundedFractionRange(loProb, hiProb);
      consequences.push(`>= ${letters} ${preview.upper.missionCode}: ${r.fullText}`);
    }

    return {
      outcomeBar: {
        label:
          firstRange !== null
            ? `Mission ${preview.upper.missionCode} (${drawsText} bonus draws) · ≥ ${firstThreshold} ${preview.upper.missionCode} · ${firstRange.fullText}`
            : `Mission ${preview.upper.missionCode} (${drawsText} bonus draws)`,
        percentage: null,
        fractionText: firstRange?.fractionRangeText ?? null,
        segments: [],
      },
      consequences,
      working: buildBoundedWorking(lowerWorking, upperWorking),
      knowledge: buildKnowledgeMeta(
        "bounded",
        lowerWorking.hasPrivateItems || upperWorking.hasPrivateItems,
      ),
      commitAction: { label: commitLabel, enabled, disabledReason },
    };
  }
  const value = preview.value;
  const working = mapBreakdownWorking(value.breakdown);
  const required = resolveEffectiveMissionMinLetters({
    code: value.missionCode, minLetters: value.effectiveRequiredLetters ?? value.minLetters ?? 1,
  }, value.loyalty ?? null);
  const letters = value.remainingLetters ?? required;
  const probability = value.exactFraction ?? value.singleLetterProbabilities.find(p => p.letters === letters)?.probability;
  if (!probability) return buildUnknownCard("Mission Summary", "unrevealed_target_state", commitLabel, enabled, disabledReason);
  const formattedFirst = formatFraction(probability);

  return {
    outcomeBar: {
      label: `Mission ${value.missionCode} (${value.bonusDraws} bonus draws) · ≥ ${letters} ${value.missionCode} · ${percent(formattedFirst)} (${formattedFirst.fractionText})`,
      percentage: formattedFirst.percentage,
      fractionText: formattedFirst.fractionText,
      // Cumulative thresholds overlap. Only the headline occupies the bar.
      segments: [{ label: `≥ ${letters} ${value.missionCode}`, ...formattedFirst, tone: "insurgent" }],
    },
    consequences: [
      `Bonus draws: ${value.bonusDraws}`,
      ...value.singleLetterProbabilities.map((entry) => {
        const f = formatFraction(entry.probability);
        return `>= ${entry.letters} ${value.missionCode}: ${percent(f)} (${f.fractionText})`;
      }),
    ],
    working: {
      title: working.title,
      baseLabel: working.baseLabel,
      orderedSteps: working.orderedSteps,
      finalTarget: working.finalTarget,
      notes: working.notes,
    },
    knowledge: buildKnowledgeMeta("exact", working.hasPrivateItems),
    commitAction: { label: commitLabel, enabled, disabledReason },
  };
}

export function buildOddsCardFromItemUse(
  preview: Preview<ItemUsePreview>,
  commitLabel: string,
  enabled = true,
  disabledReason: string | null = null,
): OddsCardModel<OutcomeBarSegment> {
  if (preview.kind === "unknown") {
    return buildUnknownCard("Item Declaration", preview.reason, commitLabel, enabled, disabledReason);
  }
  if (preview.kind === "bounded") {
    const loProb = preview.lower.breakdownProbability;
    const hiProb = preview.upper.breakdownProbability;
    const range =
      loProb !== null && hiProb !== null
        ? formatBoundedFractionRange(loProb, hiProb)
        : null;
    const isPrivate = preview.lower.privateToViewer || preview.upper.privateToViewer;
    return {
      outcomeBar: {
        label:
          range !== null
            ? `Breakdown risk ${range.fullText}`
            : "Breakdown risk (bounded)",
        percentage: null,
        fractionText: range?.fractionRangeText ?? null,
        segments: [],
      },
      consequences: [
        preview.upper.summary,
        range !== null
          ? `Breakdown chance: ${range.fullText}`
          : "Bounded item effect depending on concealed enemy state.",
      ],
      working: {
        title: `Item ${preview.upper.possessionId} (${preview.upper.modeId})`,
        baseLabel: isPrivate ? "Undeclared personal item" : "Publicly declared item",
        orderedSteps: [
          {
            label: preview.upper.summary,
            deltaText: preview.upper.modeId,
            privateToViewer: isPrivate,
          },
        ],
        finalTarget: preview.upper.modeId,
        notes: isPrivate ? ["Only you can see this until declared."] : [],
      },
      knowledge: buildKnowledgeMeta("bounded", isPrivate),
      commitAction: { label: commitLabel, enabled, disabledReason },
    };
  }
  const value = preview.value;
  const breakdownProb =
    value.breakdownProbability !== null ? formatFraction(value.breakdownProbability) : null;

  return {
    outcomeBar: {
      label:
        breakdownProb !== null
          ? `Breakdown risk ${percent(breakdownProb)} (${breakdownProb.fractionText})`
          : "No breakdown roll",
      percentage: breakdownProb?.percentage ?? 0,
      fractionText: breakdownProb?.fractionText ?? "0/6",
      segments:
        breakdownProb !== null
          ? [{ label: "Breakdown", ...breakdownProb, tone: "alert" }]
          : [],
    },
    consequences: [
      value.summary,
      breakdownProb !== null
        ? `Breakdown chance: ${percent(breakdownProb)} (${breakdownProb.fractionText})`
        : "Permanent / single-use mode (no breakdown roll).",
    ],
    working: {
      title: `Item ${value.possessionId} (${value.modeId})`,
      baseLabel: value.privateToViewer ? "Undeclared personal item" : "Publicly declared item",
      orderedSteps: [
        {
          label: value.summary,
          deltaText: value.modeId,
          privateToViewer: value.privateToViewer,
        },
      ],
      finalTarget: value.modeId,
      notes: value.privateToViewer ? ["Only you can see this until declared."] : [],
    },
    knowledge: buildKnowledgeMeta("exact", value.privateToViewer),
    commitAction: { label: commitLabel, enabled, disabledReason },
  };
}
