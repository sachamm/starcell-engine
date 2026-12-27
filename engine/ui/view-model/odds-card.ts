import type {
  Preview,
  PublicReason,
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

export type OutcomeTone = "insurgent" | "hegemony" | "alert" | "neutral";

export interface OutcomeBarSegment {
  readonly label: string;
  readonly percentage: number;
  readonly fractionText: string;
  readonly tone: OutcomeTone;
}

export interface OddsCardWorkingStep {
  readonly label: string;
  readonly deltaText: string;
  readonly privateToViewer: boolean;
}

export interface OddsCardModel {
  readonly outcomeBar: {
    readonly label: string;
    readonly percentage: number | null;
    readonly fractionText: string | null;
    readonly segments: readonly OutcomeBarSegment[];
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

export function formatFraction(fraction: Fraction): {
  readonly percentage: number;
  readonly fractionText: string;
} {
  if (fraction.denominator <= 0) {
    return { percentage: 0, fractionText: "0/0" };
  }
  const pct = Math.round((fraction.numerator / fraction.denominator) * 100);
  return {
    percentage: Math.max(0, Math.min(100, pct)),
    fractionText: `${fraction.numerator}/${fraction.denominator}`,
  };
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

  const parityLabel =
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
): OddsCardModel {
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
): OddsCardModel {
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

export function buildOddsCardFromDetection(
  preview: Preview<DetectionOddsPreview>,
  commitLabel: string,
  enabled = true,
  disabledReason: string | null = null,
): OddsCardModel {
  if (preview.kind === "unknown") {
    return buildUnknownCard("Detection Check", preview.reason, commitLabel, enabled, disabledReason);
  }
  const value = preview.kind === "exact" ? preview.value : preview.upper;
  const working = mapBreakdownWorking(value.breakdown);
  const undetected = formatFraction(value.outcomes.U);
  const detected = formatFraction(value.outcomes.D);
  const damaged = formatFraction(value.outcomes.Dd);
  const eliminated = formatFraction(value.outcomes.E);

  return {
    outcomeBar: {
      label: `Undetected ${undetected.percentage}% (${undetected.fractionText})`,
      percentage: undetected.percentage,
      fractionText: undetected.fractionText,
      segments: [
        { label: "Undetected", ...undetected, tone: "insurgent" },
        { label: "Detected", ...detected, tone: "hegemony" },
        { label: "Damaged", ...damaged, tone: "alert" },
        { label: "Eliminated", ...eliminated, tone: "alert" },
      ],
    },
    consequences: [
      `Undetected (U): ${undetected.percentage}% (${undetected.fractionText})`,
      `Detected (D): ${detected.percentage}% (${detected.fractionText})`,
      `Detected & Damaged (Dd): ${damaged.percentage}% (${damaged.fractionText})`,
      `Eliminated (E): ${eliminated.percentage}% (${eliminated.fractionText})`,
    ],
    working: {
      title: working.title,
      baseLabel: working.baseLabel,
      orderedSteps: working.orderedSteps,
      finalTarget: working.finalTarget,
      notes: working.notes,
    },
    knowledge: buildKnowledgeMeta(preview.kind, working.hasPrivateItems),
    commitAction: { label: commitLabel, enabled, disabledReason },
  };
}

export function buildOddsCardFromSearch(
  preview: Preview<SearchOddsPreview>,
  commitLabel: string,
  enabled = true,
  disabledReason: string | null = null,
): OddsCardModel {
  if (preview.kind === "unknown") {
    return buildUnknownCard("Search Odds", preview.reason, commitLabel, enabled, disabledReason);
  }
  const value = preview.kind === "exact" ? preview.value : preview.upper;
  const working = mapBreakdownWorking(value.breakdown);
  const found = formatFraction(value.foundProbability);
  const missedNum = Math.max(0, value.foundProbability.denominator - value.foundProbability.numerator);
  const missed = formatFraction({
    numerator: missedNum,
    denominator: value.foundProbability.denominator,
  });

  return {
    outcomeBar: {
      label: `Found ${found.percentage}% (${found.fractionText})`,
      percentage: found.percentage,
      fractionText: found.fractionText,
      segments: [
        { label: "Found", ...found, tone: "alert" },
        { label: "Evaded", ...missed, tone: "insurgent" },
      ],
    },
    consequences: [
      value.consumesRng
        ? `Target found on ${found.fractionText} (${found.percentage}%).`
        : "Automatic result (consumes 0 RNG draws).",
    ],
    working: {
      title: working.title,
      baseLabel: working.baseLabel,
      orderedSteps: working.orderedSteps,
      finalTarget: working.finalTarget,
      notes: working.notes,
    },
    knowledge: buildKnowledgeMeta(preview.kind, working.hasPrivateItems),
    commitAction: { label: commitLabel, enabled, disabledReason },
  };
}

export function buildOddsCardFromMilitaryCombat(
  preview: Preview<MilitaryCombatPreview>,
  commitLabel: string,
  enabled = true,
  disabledReason: string | null = null,
): OddsCardModel {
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
): OddsCardModel {
  if (preview.kind === "unknown") {
    return buildUnknownCard("Operative Combat", preview.reason, commitLabel, enabled, disabledReason);
  }
  const value = preview.kind === "exact" ? preview.value : preview.upper;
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
  if (value.objective === "capture") {
    consequences.push(`Capture chance this round: ${cap.percentage}% (${cap.fractionText})`);
  }

  return {
    outcomeBar: {
      label:
        value.objective === "capture"
          ? `Capture ${cap.percentage}% (${cap.fractionText})`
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
    knowledge: buildKnowledgeMeta(preview.kind, working.hasPrivateItems),
    commitAction: { label: commitLabel, enabled, disabledReason },
  };
}

export function buildOddsCardFromContinueMission(
  preview: Preview<ContinueMissionPreview>,
  commitLabel: string,
  enabled = true,
  disabledReason: string | null = null,
): OddsCardModel {
  if (preview.kind === "unknown") {
    return buildUnknownCard("Mission Banking", preview.reason, commitLabel, enabled, disabledReason);
  }
  const value = preview.kind === "exact" ? preview.value : preview.upper;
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
    knowledge: buildKnowledgeMeta(preview.kind, false),
    commitAction: { label: commitLabel, enabled, disabledReason },
  };
}

export function buildOddsCardFromMissionSummary(
  preview: Preview<MissionSummaryPreview>,
  commitLabel: string,
  enabled = true,
  disabledReason: string | null = null,
): OddsCardModel {
  if (preview.kind === "unknown") {
    return buildUnknownCard("Mission Summary", preview.reason, commitLabel, enabled, disabledReason);
  }
  const value = preview.kind === "exact" ? preview.value : preview.upper;
  const working = mapBreakdownWorking(value.breakdown);
  const firstProb = value.singleLetterProbabilities[0];
  const formattedFirst = firstProb !== undefined ? formatFraction(firstProb.probability) : null;

  return {
    outcomeBar: {
      label:
        formattedFirst !== null
          ? `Mission ${value.missionCode} (${value.bonusDraws} bonus draws) · ${formattedFirst.percentage}% (${formattedFirst.fractionText})`
          : `Mission ${value.missionCode} (${value.bonusDraws} bonus draws)`,
      percentage: formattedFirst?.percentage ?? null,
      fractionText: formattedFirst?.fractionText ?? null,
      segments: value.singleLetterProbabilities.map((entry) => {
        const f = formatFraction(entry.probability);
        return {
          label: `${entry.letters} ${value.missionCode}`,
          ...f,
          tone: "insurgent" as const,
        };
      }),
    },
    consequences: [
      `Bonus draws: ${value.bonusDraws}`,
      ...value.singleLetterProbabilities.map((entry) => {
        const f = formatFraction(entry.probability);
        return `>= ${entry.letters} ${value.missionCode}: ${f.percentage}% (${f.fractionText})`;
      }),
    ],
    working: {
      title: working.title,
      baseLabel: working.baseLabel,
      orderedSteps: working.orderedSteps,
      finalTarget: working.finalTarget,
      notes: working.notes,
    },
    knowledge: buildKnowledgeMeta(preview.kind, working.hasPrivateItems),
    commitAction: { label: commitLabel, enabled, disabledReason },
  };
}

export function buildOddsCardFromItemUse(
  preview: Preview<ItemUsePreview>,
  commitLabel: string,
  enabled = true,
  disabledReason: string | null = null,
): OddsCardModel {
  if (preview.kind === "unknown") {
    return buildUnknownCard("Item Declaration", preview.reason, commitLabel, enabled, disabledReason);
  }
  const value = preview.kind === "exact" ? preview.value : preview.upper;
  const breakdownProb =
    value.breakdownProbability !== null ? formatFraction(value.breakdownProbability) : null;

  return {
    outcomeBar: {
      label:
        breakdownProb !== null
          ? `Breakdown risk ${breakdownProb.percentage}% (${breakdownProb.fractionText})`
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
        ? `Breakdown chance: ${breakdownProb.percentage}% (${breakdownProb.fractionText})`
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
    knowledge: buildKnowledgeMeta(preview.kind, value.privateToViewer),
    commitAction: { label: commitLabel, enabled, disabledReason },
  };
}
