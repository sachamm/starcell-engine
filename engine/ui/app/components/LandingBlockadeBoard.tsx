import { useMemo, useState } from "preact/hooks";
import type { PublicCatalog } from "../../../core/client.js";
import type { UnitId } from "../../../core/ids.js";
import type { ObservedStateV2 } from "../../../core/observation.js";
import {
  previewDeterminedAssault,
  previewOrbitalLanding,
  provinceLossMultiplier,
} from "../../../rules/queries/province-queries.js";

export type LandingDecisionKind =
  | "landing.surfaceMove"
  | "landing.blockadeSelect"
  | "landing.determinedAssault";

export interface LandingUnitOption {
  readonly unitId: UnitId;
  readonly label: string;
  readonly strength: number;
}

export interface LandingBlockadeBoardProps {
  readonly observed: ObservedStateV2;
  readonly catalog: PublicCatalog;
  readonly decisionKind: LandingDecisionKind;
  readonly landingUnits: readonly LandingUnitOption[];
  readonly opposingOrbitalBlockerCount: number;
  readonly concealedBlockerMin?: number | undefined;
  readonly concealedBlockerMax?: number | undefined;
  readonly defenderStrength?: number | undefined;
  readonly targetIsPdb?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly onCommitLandingOrder?: (landingPriorityOrder: readonly UnitId[]) => void;
  readonly onCommitDeterminedAssault?: (useDeterminedAssault: boolean) => void;
  readonly onPass?: () => void;
}

export function LandingBlockadeBoard({
  observed,
  catalog,
  decisionKind,
  landingUnits,
  opposingOrbitalBlockerCount,
  concealedBlockerMin,
  concealedBlockerMax,
  defenderStrength = 0,
  targetIsPdb = false,
  disabled = false,
  onCommitLandingOrder,
  onCommitDeterminedAssault,
  onPass,
}: LandingBlockadeBoardProps) {
  const [order, setOrder] = useState<readonly UnitId[]>(() => landingUnits.map((u) => u.unitId));
  const unitById = useMemo(
    () => new Map(landingUnits.map((u) => [u.unitId, u])),
    [landingUnits],
  );

  const moveItem = (index: number, delta: -1 | 1) => {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= order.length) return;
    const copy = [...order];
    const tmp = copy[index]!;
    copy[index] = copy[nextIdx]!;
    copy[nextIdx] = tmp;
    setOrder(copy);
  };

  // Bounded { lower, upper } specialist-ambush range when concealed blockers may vary
  const landingPreview = useMemo(() => {
    if (decisionKind === "landing.determinedAssault") return null;
    const hasConcealedBounds =
      concealedBlockerMin !== undefined &&
      concealedBlockerMax !== undefined &&
      concealedBlockerMax > concealedBlockerMin;
    if (hasConcealedBounds) {
      const lower = previewOrbitalLanding({
        landingUnitIds: order,
        opposingOrbitalBlockerCount: concealedBlockerMax,
      });
      const upper = previewOrbitalLanding({
        landingUnitIds: order,
        opposingOrbitalBlockerCount: concealedBlockerMin,
      });
      if (lower.kind === "exact" && upper.kind === "exact") {
        return { kind: "bounded" as const, lower: lower.value, upper: upper.value };
      }
    }
    return previewOrbitalLanding({
      landingUnitIds: order,
      opposingOrbitalBlockerCount,
    });
  }, [decisionKind, order, opposingOrbitalBlockerCount, concealedBlockerMin, concealedBlockerMax]);

  const largeBattle = catalog.ruleset.variantFlags.largeBattleCasualtyScaling === true;
  const assaultPreview = useMemo(() => {
    if (decisionKind !== "landing.determinedAssault") return null;
    return previewDeterminedAssault({
      largeBattleCasualtyScaling: largeBattle,
      declarerRole: observed.viewerRole,
      attackerRole: observed.viewerRole,
      attackingUnitStrengths: landingUnits.map((u) => u.strength),
      defenderStrength,
      targetIsPdb,
      ...(catalog.ruleset.tableOverrides !== undefined
        ? { tableOverrides: catalog.ruleset.tableOverrides }
        : {}),
    });
  }, [decisionKind, largeBattle, observed.viewerRole, landingUnits, defenderStrength, targetIsPdb, catalog.ruleset.tableOverrides]);

  const totalBattleStrength = useMemo(
    () =>
      BigInt(landingUnits.reduce((sum, u) => sum + u.strength, 0)) + BigInt(defenderStrength),
    [landingUnits, defenderStrength],
  );
  const assaultMultiplier = provinceLossMultiplier(totalBattleStrength, largeBattle, true);

  if (decisionKind === "landing.determinedAssault") {
    const eligible = assaultPreview?.kind === "exact" && assaultPreview.value.eligible;
    return (
      <section
        class="sp-section sp-landing-blockade"
        data-testid="landing-blockade-board"
        data-kind="landing.determinedAssault"
        aria-label="Determined Assault"
      >
        <h3>Determined Assault</h3>
        <p class="sp-muted">
          Column shift: <strong>−2</strong> (defender&apos;s favor) · Casualty multiplier:{" "}
          <strong data-testid="determined-assault-multiplier">{assaultMultiplier}×</strong> losses for both sides.
        </p>

        {assaultPreview?.kind === "exact" && (
          <div class="sp-odds-summary" data-testid="determined-assault-preview">
            <strong>{assaultPreview.value.breakdown.title}</strong>
            {assaultPreview.value.eligible ? (
              <p class="sp-muted">
                Col {assaultPreview.value.finalColumnKey} · Attacker{" "}
                {assaultPreview.value.doubledAttackerLossRange?.[0]}–
                {assaultPreview.value.doubledAttackerLossRange?.[1]} SP · Defender{" "}
                {assaultPreview.value.doubledDefenderLossRange?.[0]}–
                {assaultPreview.value.doubledDefenderLossRange?.[1]} SP
              </p>
            ) : (
              <p class="sp-muted">{assaultPreview.value.ineligibilityReason}</p>
            )}
          </div>
        )}

        <div class="sp-deploy-actions">
          <button
            type="button"
            class="sp-btn-xs"
            style="min-height:36px;min-width:36px;"
            aria-disabled={disabled ? "true" : undefined}
            onClick={() => {
              if (!disabled) onCommitDeterminedAssault?.(false);
            }}
          >
            Standard Assault
          </button>
          <button
            type="button"
            class="sp-btn-primary"
            data-role={observed.viewerRole}
            style="min-height:36px;min-width:36px;"
            aria-disabled={disabled || !eligible ? "true" : undefined}
            onClick={() => {
              if (!disabled && eligible) onCommitDeterminedAssault?.(true);
            }}
          >
            Declare Determined Assault (−2 / {assaultMultiplier}×)
          </button>
        </div>
      </section>
    );
  }

  return (
    <section
      class="sp-section sp-landing-blockade"
      data-testid="landing-blockade-board"
      data-kind={decisionKind}
      aria-label="Orbital Landing Priority and Blockade"
    >
      <h3>
        {decisionKind === "landing.blockadeSelect"
          ? "Orbital Landing Blockade Order"
          : "Orbital Surface Landing Priority"}
      </h3>
      <p class="sp-muted">
        Order landing units from highest to lowest priority. 1-for-1 orbital blocking applies from the end of the list.
      </p>

      <ol class="sp-landing-priority-list" data-testid="landing-priority-order">
        {order.map((unitId, idx) => {
          const unit = unitById.get(unitId);
          return (
            <li
              key={unitId}
              class="sp-landing-priority-row"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  moveItem(idx, -1);
                } else if (e.key === "ArrowDown") {
                  e.preventDefault();
                  moveItem(idx, 1);
                }
              }}
            >
              <span>
                #{idx + 1} · <strong>{unit?.label ?? unitId}</strong>
                {unit ? ` (${unit.strength} SP)` : ""}
              </span>
              <span class="sp-chip-row">
                <button
                  type="button"
                  class="sp-btn-xs"
                  aria-label={`Move ${unit?.label ?? unitId} up`}
                  aria-disabled={disabled || idx === 0 ? "true" : undefined}
                  style="min-height:36px;min-width:36px;"
                  onClick={() => { if (!disabled && idx > 0) moveItem(idx, -1); }}
                >
                  Move up
                </button>
                <button
                  type="button"
                  class="sp-btn-xs"
                  aria-label={`Move ${unit?.label ?? unitId} down`}
                  aria-disabled={disabled || idx === order.length - 1 ? "true" : undefined}
                  style="min-height:36px;min-width:36px;"
                  onClick={() => { if (!disabled && idx < order.length - 1) moveItem(idx, 1); }}
                >
                  Move down
                </button>
              </span>
            </li>
          );
        })}
      </ol>

      {landingPreview?.kind === "bounded" && (
        <div class="sp-odds-summary" data-testid="landing-bounded-preview">
          <strong>Bounded Landing Forecast (Specialist-Ambush Uncertainty)</strong>
          <p class="sp-muted">
            Guaranteed landed: {landingPreview.lower.guaranteedLandedCount}–
            {landingPreview.upper.guaranteedLandedCount} · Potentially blocked:{" "}
            {landingPreview.upper.requiredBlockedCount}–{landingPreview.lower.requiredBlockedCount}
          </p>
        </div>
      )}

      {landingPreview?.kind === "exact" && (
        <div class="sp-odds-summary" data-testid="landing-exact-preview">
          <strong>{landingPreview.value.breakdown.title}</strong>
          <p class="sp-muted">{landingPreview.value.breakdown.finalColumnOrTarget}</p>
        </div>
      )}

      <div class="sp-deploy-actions">
        {decisionKind === "landing.surfaceMove" && onPass && (
          <button
            type="button"
            class="sp-btn-xs"
            style="min-height:36px;min-width:36px;"
            aria-disabled={disabled ? "true" : undefined}
            onClick={() => { if (!disabled) onPass(); }}
          >
            End Surface Landings
          </button>
        )}
        <button
          type="button"
          class="sp-btn-primary"
          data-role={observed.viewerRole}
          style="min-height:36px;min-width:36px;"
          aria-disabled={disabled || order.length === 0 ? "true" : undefined}
          onClick={() => {
            if (!disabled && order.length > 0) onCommitLandingOrder?.(order);
          }}
        >
          Confirm Landing Priority
        </button>
      </div>
    </section>
  );
}
