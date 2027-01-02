import { useMemo, useState } from "preact/hooks";
import type { PublicCatalog } from "../../../core/client.js";
import type { PlanetId, UnitId } from "../../../core/ids.js";
import type { ObservedStateV2 } from "../../../core/observation.js";
import { previewOrbitalInterception } from "../../../rules/queries/province-queries.js";

export type TransitInterruptKind = "space.interceptEntryExit" | "space.interceptStationary";

export interface TransitInterruptTargetStack {
  /** Viewer-local opaque target handle (e.g., `vh_t_1`). */
  readonly targetStackHandle: string;
  readonly label: string;
  readonly unitCount: number;
  readonly visibleStrength: number;
}

export interface TransitInterruptStageProps {
  readonly observed: ObservedStateV2;
  readonly catalog: PublicCatalog;
  readonly decisionKind: TransitInterruptKind;
  readonly planetId: PlanetId;
  readonly crossingId?: string | undefined;
  readonly enteringStackSummary?: string | undefined;
  readonly targetStacks: readonly TransitInterruptTargetStack[];
  readonly eligibleInterceptorUnitIds: readonly UnitId[];
  readonly totalInterceptorStrength: number;
  readonly alreadyActiveInterceptionStack?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly onCommitIntercept?: (targetStackHandle: string) => void;
  readonly onDecline?: () => void;
}

export function TransitInterruptStage({
  observed,
  catalog,
  decisionKind,
  planetId,
  crossingId,
  enteringStackSummary,
  targetStacks,
  eligibleInterceptorUnitIds,
  totalInterceptorStrength,
  alreadyActiveInterceptionStack = false,
  disabled = false,
  onCommitIntercept,
  onDecline,
}: TransitInterruptStageProps) {
  const [selectedHandle, setSelectedHandle] = useState<string>(
    targetStacks[0]?.targetStackHandle ?? "",
  );
  const selectedTarget = targetStacks.find((t) => t.targetStackHandle === selectedHandle) ?? targetStacks[0];

  const interceptPreview = useMemo(
    () =>
      previewOrbitalInterception({
        kind: decisionKind === "space.interceptStationary" ? "stationary" : "entry_exit",
        allowStationaryOrbitalInterception: catalog.ruleset.allowStationaryOrbitalInterception === true,
        eligibleInterceptorUnitIds,
        totalInterceptorStrength,
        targetStackStrength: selectedTarget?.visibleStrength ?? 0,
        alreadyActiveInterceptionStack,
      }),
    [
      decisionKind,
      catalog.ruleset.allowStationaryOrbitalInterception,
      eligibleInterceptorUnitIds,
      totalInterceptorStrength,
      selectedTarget?.visibleStrength,
      alreadyActiveInterceptionStack,
    ],
  );

  const isLegal = interceptPreview.kind === "exact" && interceptPreview.value.legal;

  return (
    <section
      class="sp-section sp-transit-interrupt"
      data-testid="transit-interrupt-stage"
      data-kind={decisionKind}
      data-planet-id={planetId}
      aria-label={
        decisionKind === "space.interceptStationary"
          ? "Stationary Orbital Interception"
          : "Orbital Entry/Exit Interception"
      }
    >
      <header class="sp-combat-stage-head">
        <h3>
          {decisionKind === "space.interceptStationary"
            ? "Stationary Orbital Interception"
            : "Orbital Entry / Exit Interception"}
        </h3>
        {crossingId && (
          <span class="sp-pill" data-testid="transit-crossing-id">
            Crossing {crossingId}
          </span>
        )}
      </header>

      {enteringStackSummary && (
        <p class="sp-muted" data-testid="entering-stack-summary">
          {enteringStackSummary}
        </p>
      )}

      <div class="sp-chip-row" role="radiogroup" aria-label="Target orbital stack">
        {targetStacks.map((stack) => {
          const active = selectedTarget?.targetStackHandle === stack.targetStackHandle;
          return (
            <button
              key={stack.targetStackHandle}
              type="button"
              role="radio"
              aria-checked={active}
              data-target-handle={stack.targetStackHandle}
              class={`sp-force-card${active ? " sp-selected" : ""}`}
              style="min-height:36px;min-width:36px;"
              onClick={() => setSelectedHandle(stack.targetStackHandle)}
            >
              <strong>{stack.label}</strong>
              <span class="sp-muted">
                {stack.targetStackHandle} · {stack.unitCount} unit{stack.unitCount === 1 ? "" : "s"}
              </span>
            </button>
          );
        })}
      </div>

      {interceptPreview.kind === "exact" && (
        <div class="sp-odds-summary" data-testid="interception-preview">
          <strong>{interceptPreview.value.breakdown.title}</strong>
          <p class="sp-muted">
            {interceptPreview.value.legal
              ? `Commit ${eligibleInterceptorUnitIds.length} interceptor(s) (${totalInterceptorStrength} SP) — excluded from orbital detection.`
              : interceptPreview.value.reason ?? "Interception ineligible."}
          </p>
        </div>
      )}

      <div class="sp-deploy-actions">
        {onDecline && (
          <button
            type="button"
            class="sp-btn-xs"
            style="min-height:36px;min-width:36px;"
            aria-disabled={disabled ? "true" : undefined}
            onClick={() => { if (!disabled) onDecline(); }}
          >
            {decisionKind === "space.interceptStationary"
              ? "Decline Stationary Interception"
              : "Decline Interception"}
          </button>
        )}
        <button
          type="button"
          class="sp-btn-primary"
          data-role={observed.viewerRole}
          style="min-height:36px;min-width:36px;"
          aria-disabled={disabled || !isLegal || !selectedTarget ? "true" : undefined}
          onClick={() => {
            if (disabled || !isLegal || !selectedTarget) return;
            onCommitIntercept?.(selectedTarget.targetStackHandle);
          }}
        >
          Commit Whole-Stack Interception
        </button>
      </div>
    </section>
  );
}
