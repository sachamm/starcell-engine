import { useMemo, useState } from "preact/hooks";
import type { PublicCatalog } from "../../../core/client.js";
import type { EnvironType, PlanetId, UnitTemplateId } from "../../../core/ids.js";
import type { ObservedStateV2 } from "../../../core/observation.js";
import { resolveEffectiveUnitTemplate, templateSupportsEnvironType } from "../../../core/unit-resolve.js";
import { previewHqDisclosure } from "../../../rules/queries/province-queries.js";

const ALL_ENVIRON_TYPES: readonly EnvironType[] = ["urban", "wild", "fire", "liquid", "subterranean"];

export type PdbUpgradeOperation = "raise_level" | "place_up" | "reduce_level";

export interface ForceStorePurchaseDraft {
  readonly templateId: UnitTemplateId;
  readonly count: number;
  readonly environType?: EnvironType | undefined;
}

export interface ForceStorePdbDraft {
  readonly planetId: PlanetId;
  readonly operation: PdbUpgradeOperation;
}

export interface ForceStoreBoardProps {
  readonly observed: ObservedStateV2;
  readonly catalog: PublicCatalog;
  readonly mode: "purchase" | "upgrade_pdb";
  readonly disabled?: boolean | undefined;
  readonly onCommitPurchase?: (draft: ForceStorePurchaseDraft) => void;
  readonly onCommitPdbUpgrade?: (draft: ForceStorePdbDraft) => void;
  readonly onSkip?: () => void;
}

export function ForceStoreBoard({
  observed,
  catalog,
  mode,
  disabled = false,
  onCommitPurchase,
  onCommitPdbUpgrade,
  onSkip,
}: ForceStoreBoardProps) {
  const viewerRole = observed.viewerRole;
  const economy = observed.economy;
  const fpTreasury = economy?.forcePointsByRole[viewerRole] ?? 0;
  const poolRemaining = economy?.poolRemainingByTemplate ?? {};
  const purchasedCaps = economy?.purchasedCaps?.[viewerRole] ?? {};
  const roleCaps = catalog.specialPurchaseCapsByRole?.[viewerRole];

  const availableTemplates = useMemo(
    () =>
      catalog.units
        .filter((u) => u.role === viewerRole && u.availableTiers.includes("province"))
        .map((u) => resolveEffectiveUnitTemplate(u, "province")),
    [catalog.units, viewerRole],
  );

  const [selectedTemplateId, setSelectedTemplateId] = useState<UnitTemplateId>(
    availableTemplates[0]?.id ?? "",
  );
  const [selectedEnvironType, setSelectedEnvironType] = useState<EnvironType>("urban");
  const [count, setCount] = useState<number>(1);

  const controlledPlanets = useMemo(
    () => observed.planets.filter((p) => p.actualController === viewerRole),
    [observed.planets, viewerRole],
  );
  const [selectedPlanetId, setSelectedPlanetId] = useState<PlanetId>(
    controlledPlanets[0]?.id ?? observed.planets[0]?.id ?? "",
  );
  const [selectedOperation, setSelectedOperation] = useState<PdbUpgradeOperation>("raise_level");

  const planetNameById = useMemo(() => {
    const map = new Map<PlanetId, string>();
    for (const sys of catalog.systems) {
      for (const p of sys.planets) map.set(p.id, p.name);
    }
    return map;
  }, [catalog.systems]);

  const activeTemplate = availableTemplates.find((t) => t.id === selectedTemplateId) ?? availableTemplates[0];
  const supportedTerrains: readonly EnvironType[] = useMemo(() => {
    if (!activeTemplate) return [];
    const matching = ALL_ENVIRON_TYPES.filter((t) => templateSupportsEnvironType(activeTemplate, t));
    return matching.length > 0 ? matching : ALL_ENVIRON_TYPES;
  }, [activeTemplate]);

  const remainingForSelected = activeTemplate ? (poolRemaining[activeTemplate.id] ?? 0) : 0;
  const unitCost = activeTemplate?.forcePointCost ?? 0;
  const totalCost = unitCost * count;
  const canAffordPurchase =
    !disabled &&
    activeTemplate !== undefined &&
    count >= 1 &&
    count <= remainingForSelected &&
    totalCost <= fpTreasury;

  // Owner-only fixed_baseline HQ disclosure warning for PDB upgrades
  const hqMode = catalog.ruleset.hqMode ?? "disabled";
  const ownerHqPlanetId =
    viewerRole === "insurgent" && observed.hq.mode !== "disabled" && observed.hq.role === "insurgent"
      ? observed.hq.locationPlanetId
      : null;
  const ownerHqPreviouslyRevealed =
    viewerRole === "insurgent" && observed.hq.mode !== "disabled" && observed.hq.role === "insurgent"
      ? observed.hq.hqRevealed
      : false;

  const pdbDisclosurePreview = useMemo(() => {
    if (mode !== "upgrade_pdb" || viewerRole !== "insurgent" || hqMode !== "fixed_baseline") {
      return null;
    }
    return previewHqDisclosure({
      kind: "pdb_change",
      viewerRole,
      hqMode,
      wasPreviouslyRevealed: ownerHqPreviouslyRevealed,
      atHqPlanet: ownerHqPlanetId !== null && ownerHqPlanetId === selectedPlanetId,
      operation: selectedOperation,
    });
  }, [mode, viewerRole, hqMode, ownerHqPreviouslyRevealed, ownerHqPlanetId, selectedPlanetId, selectedOperation]);

  const disclosureWarning =
    pdbDisclosurePreview?.kind === "exact" &&
    pdbDisclosurePreview.value.appendsImmutableConfirmation
      ? pdbDisclosurePreview.value.summary
      : null;

  return (
    <section
      class="sp-section sp-force-store"
      data-testid="force-store-board"
      aria-label={mode === "purchase" ? "Province Force Store" : "Planetary Defense Base Upgrades"}
    >
      <header class="sp-force-store-head">
        <h3>{mode === "purchase" ? "Force Store · Purchase Units" : "Planetary Defense Base Upgrade"}</h3>
        <span class="sp-pill" data-testid="fp-treasury">
          FP Treasury: <b>{fpTreasury}</b>
        </span>
      </header>

      {mode === "purchase" ? (
        <div class="sp-force-store-body">
          {roleCaps && (
            <div class="sp-chip-row" data-testid="special-purchase-caps">
              {Object.entries(roleCaps).map(([capKey, limit]) => {
                if (typeof limit !== "number") return null;
                const used = purchasedCaps[capKey] ?? 0;
                return (
                  <span key={capKey} class="sp-chip">
                    {capKey}: {used}/{limit}
                  </span>
                );
              })}
            </div>
          )}

          <div class="sp-force-store-list" role="radiogroup" aria-label="Unit templates">
            {availableTemplates.map((tpl) => {
              const rem = poolRemaining[tpl.id] ?? 0;
              const isSelected = activeTemplate?.id === tpl.id;
              return (
                <button
                  key={tpl.id}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  aria-disabled={disabled || rem <= 0 ? "true" : undefined}
                  class={`sp-force-card${isSelected ? " sp-selected" : ""}`}
                  style="min-height:36px;min-width:36px;"
                  onClick={() => {
                    if (disabled || rem <= 0) return;
                    setSelectedTemplateId(tpl.id);
                    const firstTerrain =
                      ALL_ENVIRON_TYPES.find((t) => templateSupportsEnvironType(tpl, t)) ?? "urban";
                    setSelectedEnvironType(firstTerrain);
                  }}
                >
                  <strong>{tpl.name}</strong>
                  <span class="sp-muted">
                    {tpl.environCombat}E / {tpl.spaceCombat}S · {tpl.forcePointCost} FP · Pool {rem}
                  </span>
                </button>
              );
            })}
          </div>

          {activeTemplate && supportedTerrains.length > 1 && (
            <label class="sp-field-row">
              <span>Target Environ Terrain</span>
              <select
                aria-label="Target environ terrain"
                data-testid="force-store-terrain-select"
                value={selectedEnvironType}
                disabled={disabled}
                style="min-height:36px;"
                onChange={(e) => setSelectedEnvironType(e.currentTarget.value as EnvironType)}
              >
                {supportedTerrains.map((terrain) => (
                  <option key={terrain} value={terrain}>
                    {terrain}
                  </option>
                ))}
              </select>
            </label>
          )}

          <div class="sp-field-row">
            <label>
              <span>Quantity</span>
              <input
                type="number"
                min={1}
                max={Math.max(1, remainingForSelected)}
                value={count}
                disabled={disabled}
                style="min-height:36px;min-width:64px;"
                onInput={(e) => {
                  const n = Number(e.currentTarget.value);
                  if (Number.isFinite(n) && n >= 1) setCount(Math.floor(n));
                }}
              />
            </label>
            <span class="sp-pill">Cost: {totalCost} FP</span>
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
                Skip Unit Purchases
              </button>
            )}
            {onCommitPurchase && (
              <button
                type="button"
                class="sp-btn-primary"
                data-role={viewerRole}
                style="min-height:36px;min-width:36px;"
                aria-disabled={!canAffordPurchase ? "true" : undefined}
                onClick={() => {
                  if (!canAffordPurchase || !activeTemplate) return;
                  onCommitPurchase({
                    templateId: activeTemplate.id,
                    count,
                    ...(supportedTerrains.length > 1 ? { environType: selectedEnvironType } : {}),
                  });
                }}
              >
                Purchase {count}× {activeTemplate?.name ?? "Unit"}
              </button>
            )}
          </div>
        </div>
      ) : (
        <div class="sp-force-store-body">
          <label class="sp-field-row">
            <span>Target Planet</span>
            <select
              aria-label="Target planet for base upgrade"
              data-testid="pdb-planet-select"
              value={selectedPlanetId}
              disabled={disabled}
              style="min-height:36px;"
              onChange={(e) => setSelectedPlanetId(e.currentTarget.value)}
            >
              {controlledPlanets.map((p) => (
                <option key={p.id} value={p.id}>
                  {planetNameById.get(p.id) ?? p.id} · Level {p.pdbLevel} ({p.pdbStatus})
                </option>
              ))}
            </select>
          </label>

          <div class="sp-chip-row" role="radiogroup" aria-label="PDB operation">
            {(
              [
                ["raise_level", "Raise Level"],
                ["place_up", "Place Up"],
                ["reduce_level", "Reduce Level"],
              ] as const
            ).map(([op, label]) => (
              <button
                key={op}
                type="button"
                role="radio"
                aria-checked={selectedOperation === op}
                aria-disabled={disabled ? "true" : undefined}
                class={`sp-btn-xs${selectedOperation === op ? " sp-selected" : ""}`}
                style="min-height:36px;min-width:36px;"
                onClick={() => { if (!disabled) setSelectedOperation(op); }}
              >
                {label}
              </button>
            ))}
          </div>

          {disclosureWarning !== null && (
            <div
              class="sp-assignment-warning"
              role="note"
              data-testid="hq-disclosure-warning"
            >
              <strong>Owner-only HQ Warning:</strong> {disclosureWarning}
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
                Skip Base Upgrade
              </button>
            )}
            {onCommitPdbUpgrade && (
              <button
                type="button"
                class="sp-btn-primary"
                data-role={viewerRole}
                style="min-height:36px;min-width:36px;"
                aria-disabled={disabled || !selectedPlanetId ? "true" : undefined}
                onClick={() => {
                  if (disabled || !selectedPlanetId) return;
                  onCommitPdbUpgrade({ planetId: selectedPlanetId, operation: selectedOperation });
                }}
              >
                Confirm Base Operation
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
