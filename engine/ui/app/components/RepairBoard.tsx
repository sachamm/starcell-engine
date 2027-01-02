import { useMemo, useState } from "preact/hooks";
import { resolveCharacterDef } from "../../../core/character-resolve.js";
import type { PublicCatalog } from "../../../core/client.js";
import type { EntityId, EnvironType, OperativeId, PossessionId, UnitTemplateId } from "../../../core/ids.js";
import type { ObservedStateV2 } from "../../../core/observation.js";
import { resolveEffectiveUnitTemplate, templateSupportsEnvironType } from "../../../core/unit-resolve.js";
import { previewRepairCheck } from "../../../rules/queries/province-queries.js";

export type RepairBoardMode = "province.repairPossession" | "province.summonSovereign";

export interface RepairCandidateItem {
  readonly id: PossessionId;
  readonly name: string;
  readonly itemKind: "possession" | "transport";
  readonly nonRepairable: boolean;
  readonly alreadyAttemptedThisPhase?: boolean | undefined;
}

export interface RepairBoardProps {
  readonly observed: ObservedStateV2;
  readonly catalog: PublicCatalog;
  readonly mode: RepairBoardMode;
  readonly repairerId?: OperativeId | undefined;
  readonly repairerAttemptsThisPhase?: number | undefined;
  readonly autoRepairAllStacked?: boolean | undefined;
  readonly candidates?: readonly RepairCandidateItem[] | undefined;
  readonly sovereignId?: EntityId | undefined;
  readonly homeEnvironType?: EnvironType | undefined;
  readonly grantBudgetFp?: number | undefined;
  readonly disabled?: boolean | undefined;
  readonly onCommitRepair?: (itemId: PossessionId) => void;
  readonly onCommitSovereignPurchase?: (templateId: UnitTemplateId) => void;
  readonly onSkip?: () => void;
}

export function RepairBoard({
  observed,
  catalog,
  mode,
  repairerId,
  repairerAttemptsThisPhase = 0,
  autoRepairAllStacked = false,
  candidates,
  sovereignId,
  homeEnvironType = "urban",
  grantBudgetFp = 0,
  disabled = false,
  onCommitRepair,
  onCommitSovereignPurchase,
  onSkip,
}: RepairBoardProps) {
  const viewerRole = observed.viewerRole;
  const repairerDef = useMemo(
    () => (repairerId ? resolveCharacterDef(catalog, { id: repairerId }) : undefined),
    [catalog, repairerId],
  );

  const repairItems: readonly RepairCandidateItem[] = useMemo(() => {
    if (candidates !== undefined) return candidates;
    const inop = observed.inoperativePossessionIds ?? [];
    return inop.map((id) => {
      const def = catalog.possessions.find((p) => p.id === id);
      return {
        id,
        name: def?.name ?? id,
        itemKind: "possession" as const,
        nonRepairable: def?.nonRepairable === true,
      };
    });
  }, [candidates, observed.inoperativePossessionIds, catalog.possessions]);

  const [selectedItemId, setSelectedItemId] = useState<PossessionId>(repairItems[0]?.id ?? "");
  const activeItem = repairItems.find((c) => c.id === selectedItemId) ?? repairItems[0];

  const repairPreview = useMemo(() => {
    if (mode !== "province.repairPossession" || !activeItem) return null;
    return previewRepairCheck({
      itemKind: activeItem.itemKind,
      damaged: true,
      nonRepairable: activeItem.nonRepairable,
      itemAlreadyAttemptedThisPhase: activeItem.alreadyAttemptedThisPhase === true,
      repairerAttemptsThisPhase,
      autoRepairAllStacked,
      repairerNavigation: repairerDef?.navigation ?? 1,
      repairerIntelligence: repairerDef?.intelligence ?? 1,
      repairerIsElite: repairerDef?.eliteOfficer === true,
    });
  }, [mode, activeItem, repairerAttemptsThisPhase, autoRepairAllStacked, repairerDef]);

  const poolRemaining = observed.economy?.poolRemainingByTemplate ?? {};
  const sovereignDef = useMemo(
    () => (sovereignId ? catalog.sovereigns?.find((s) => s.id === sovereignId) : undefined),
    [catalog.sovereigns, sovereignId],
  );

  const eligibleGrantTemplates = useMemo(() => {
    if (mode !== "province.summonSovereign") return [];
    return catalog.units
      .filter((u) => u.role === viewerRole && u.availableTiers.includes("province"))
      .map((u) => resolveEffectiveUnitTemplate(u, "province"))
      .filter((tpl) => {
        const rem = poolRemaining[tpl.id] ?? 0;
        if (rem <= 0) return false;
        if (tpl.forcePointCost > grantBudgetFp) return false;
        if (tpl.recruitmentSources && !tpl.recruitmentSources.includes("sovereign_local")) {
          return false;
        }
        return templateSupportsEnvironType(tpl, homeEnvironType);
      });
  }, [mode, catalog.units, viewerRole, poolRemaining, grantBudgetFp, homeEnvironType]);

  const [selectedGrantTplId, setSelectedGrantTplId] = useState<UnitTemplateId>(
    eligibleGrantTemplates[0]?.id ?? "",
  );
  const activeGrantTpl =
    eligibleGrantTemplates.find((t) => t.id === selectedGrantTplId) ?? eligibleGrantTemplates[0];

  if (mode === "province.summonSovereign") {
    return (
      <section
        class="sp-section sp-repair-board"
        data-testid="repair-board"
        data-kind="province.summonSovereign"
        aria-label="Sovereign Local Grant Purchase"
      >
        <header class="sp-force-store-head">
          <h3>Sovereign Local Grant · {sovereignDef?.name ?? sovereignId ?? "Sovereign"}</h3>
          <span class="sp-pill" data-testid="sovereign-grant-budget">
            Local Budget: <b>{grantBudgetFp} FP</b> · Terrain: {homeEnvironType}
          </span>
        </header>

        <div class="sp-chip-row" role="radiogroup" aria-label="Eligible local grant units">
          {eligibleGrantTemplates.map((tpl) => {
            const active = activeGrantTpl?.id === tpl.id;
            const rem = poolRemaining[tpl.id] ?? 0;
            return (
              <button
                key={tpl.id}
                type="button"
                role="radio"
                aria-checked={active}
                class={`sp-force-card${active ? " sp-selected" : ""}`}
                style="min-height:36px;min-width:36px;"
                onClick={() => setSelectedGrantTplId(tpl.id)}
              >
                <strong>{tpl.name}</strong>
                <span class="sp-muted">
                  {tpl.environCombat}E / {tpl.spaceCombat}S · {tpl.forcePointCost} FP · Pool {rem}
                </span>
              </button>
            );
          })}
          {eligibleGrantTemplates.length === 0 && (
            <span class="sp-muted">No units satisfy pool, terrain, and sovereign grant constraints.</span>
          )}
        </div>

        <div class="sp-deploy-actions">
          {onSkip && (
            <button
              type="button"
              class="sp-btn-xs"
              style="min-height:36px;min-width:36px;"
              aria-disabled={disabled ? "true" : undefined}
              onClick={() => { if (!disabled) onSkip(); }}
            >
              Skip Sovereign Grant
            </button>
          )}
          <button
            type="button"
            class="sp-btn-primary"
            data-role={viewerRole}
            style="min-height:36px;min-width:36px;"
            aria-disabled={disabled || !activeGrantTpl ? "true" : undefined}
            onClick={() => {
              if (!disabled && activeGrantTpl) onCommitSovereignPurchase?.(activeGrantTpl.id);
            }}
          >
            Deploy Grant Unit
          </button>
        </div>
      </section>
    );
  }

  const canRepair = repairPreview?.kind === "exact" && repairPreview.value.eligible;

  return (
    <section
      class="sp-section sp-repair-board"
      data-testid="repair-board"
      data-kind="province.repairPossession"
      aria-label="Possession and Transport Repair"
    >
      <header class="sp-force-store-head">
        <h3>Start-of-Mission Repair Check</h3>
        {repairerDef && (
          <span class="sp-pill">
            Repairer: {repairerDef.name} (INT {repairerDef.intelligence} / NAV {repairerDef.navigation})
          </span>
        )}
      </header>

      <div class="sp-chip-row" role="radiogroup" aria-label="Inoperative possessions and transports">
        {repairItems.map((item) => {
          const active = activeItem?.id === item.id;
          return (
            <button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={active}
              aria-disabled={disabled || item.nonRepairable ? "true" : undefined}
              class={`sp-force-card${active ? " sp-selected" : ""}`}
              style="min-height:36px;min-width:36px;"
              onClick={() => {
                if (!disabled && !item.nonRepairable) setSelectedItemId(item.id);
              }}
            >
              <strong>{item.name}</strong>
              <span class="sp-muted">
                {item.itemKind} {item.nonRepairable ? "· Non-repairable" : "· Repairable"}
              </span>
            </button>
          );
        })}
        {repairItems.length === 0 && (
          <span class="sp-muted">No inoperative repairable items.</span>
        )}
      </div>

      {repairPreview?.kind === "exact" && (
        <div class="sp-odds-summary" data-testid="repair-odds-preview">
          <strong>{repairPreview.value.breakdown.title}</strong>
          <p class="sp-muted">
            {repairPreview.value.eligible
              ? `${repairPreview.value.breakdown.finalColumnOrTarget} (${repairPreview.value.successProbability.numerator}/${repairPreview.value.successProbability.denominator})`
              : repairPreview.value.breakdown.baseLabel}
          </p>
        </div>
      )}

      <div class="sp-deploy-actions">
        {onSkip && (
          <button
            type="button"
            class="sp-btn-xs"
            style="min-height:36px;min-width:36px;"
            aria-disabled={disabled ? "true" : undefined}
            onClick={() => { if (!disabled) onSkip(); }}
          >
            Skip Repair
          </button>
        )}
        <button
          type="button"
          class="sp-btn-primary"
          data-role={viewerRole}
          style="min-height:36px;min-width:36px;"
          aria-disabled={disabled || !canRepair || !activeItem ? "true" : undefined}
          onClick={() => {
            if (!disabled && canRepair && activeItem) onCommitRepair?.(activeItem.id);
          }}
        >
          Attempt Repair
        </button>
      </div>
    </section>
  );
}
