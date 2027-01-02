import { useMemo, useState } from "preact/hooks";
import { resolveCharacterDef } from "../../../core/character-resolve.js";
import type { PublicCatalog } from "../../../core/client.js";
import type { OperativeId, PdbLevel, PlanetId, UnitId } from "../../../core/ids.js";
import type { ObservedStateV2 } from "../../../core/observation.js";
import { previewRakingFire, previewSpaceCombat } from "../../../rules/queries/province-queries.js";
import { getContextualPassLabel, getDecisionCopy } from "../../view-model/decision-presentation.js";

export type SpaceCombatDecisionKind =
  | "space.declareBattle"
  | "space.nameLeader"
  | "space.combatPosture"
  | "space.allocateLosses"
  | "space.fleetDetachAttack"
  | "space.rakeFire";

export interface SpaceCombatStageProps {
  readonly observed: ObservedStateV2;
  readonly catalog: PublicCatalog;
  readonly decisionKind: SpaceCombatDecisionKind;
  readonly planetId: PlanetId;
  readonly targetKind?: "fleet" | "pdb" | "unified" | undefined;
  readonly attackerSpaceStrength?: number | undefined;
  readonly defenderSpaceStrength?: number | undefined;
  readonly attackerSpaceLeadership?: number | undefined;
  readonly defenderSpaceLeadership?: number | undefined;
  readonly concealedEnemyUnits?: boolean | undefined;
  readonly pdbLevel?: PdbLevel | undefined;
  readonly lossCeiling?: number | undefined;
  readonly maxFeasibleRemoval?: number | undefined;
  readonly eligibleLossUnitIds?: readonly { readonly unitId: UnitId; readonly label: string; readonly strength: number }[] | undefined;
  readonly eligibleLeaderIds?: readonly OperativeId[] | undefined;
  readonly disabled?: boolean | undefined;
  readonly onCommit?: (payload: Readonly<Record<string, unknown>>) => void;
  readonly onPass?: () => void;
}

export function SpaceCombatStage({
  observed,
  catalog,
  decisionKind,
  planetId,
  targetKind = "fleet",
  attackerSpaceStrength = 0,
  defenderSpaceStrength = 0,
  attackerSpaceLeadership = 0,
  defenderSpaceLeadership = 0,
  concealedEnemyUnits = false,
  pdbLevel = 1,
  lossCeiling = 0,
  maxFeasibleRemoval,
  eligibleLossUnitIds = [],
  eligibleLeaderIds = [],
  disabled = false,
  onCommit,
  onPass,
}: SpaceCombatStageProps) {
  const [posture, setPosture] = useState<"standard" | "press" | "evasive">("standard");
  const [selectedLeaderId, setSelectedLeaderId] = useState<OperativeId | null>(null);
  const [selectedLossIds, setSelectedLossIds] = useState<readonly UnitId[]>([]);

  const variantFlags = catalog.ruleset.variantFlags;
  const unifiedActive = variantFlags.unifiedOrbitalBattlesAndPdbParticipation === true;
  const copy = getDecisionCopy(decisionKind, {
    tier: catalog.ruleset.tier,
    variantFlags,
  });
  const passLabel = getContextualPassLabel(
    decisionKind,
    { targetKind },
    { tier: catalog.ruleset.tier, variantFlags },
  );

  const spacePreview = useMemo(() => {
    if (decisionKind === "space.rakeFire") return null;
    return previewSpaceCombat({
      attackerSpaceStrength,
      defenderSpaceStrength,
      attackerSpaceLeadership,
      defenderSpaceLeadership,
      attackerPosture: posture,
      concealedEnemyUnits,
      largeBattleCasualtyScaling: variantFlags.largeBattleCasualtyScaling === true,
      ...(catalog.ruleset.tableOverrides !== undefined
        ? { tableOverrides: catalog.ruleset.tableOverrides }
        : {}),
    });
  }, [
    decisionKind,
    attackerSpaceStrength,
    defenderSpaceStrength,
    attackerSpaceLeadership,
    defenderSpaceLeadership,
    posture,
    concealedEnemyUnits,
    variantFlags.largeBattleCasualtyScaling,
    catalog.ruleset.tableOverrides,
  ]);

  const rakePreview = useMemo(() => {
    if (decisionKind !== "space.rakeFire") return null;
    const effectivePdb: 1 | 2 = pdbLevel === 2 ? 2 : 1;
    return previewRakingFire({
      pdbLevel: effectivePdb,
      targetStrength: defenderSpaceStrength || 1,
      ...(catalog.ruleset.tableOverrides !== undefined
        ? { tableOverrides: catalog.ruleset.tableOverrides }
        : {}),
    });
  }, [decisionKind, pdbLevel, defenderSpaceStrength, catalog.ruleset.tableOverrides]);

  const selectedLossStrength = useMemo(
    () =>
      eligibleLossUnitIds
        .filter((u) => selectedLossIds.includes(u.unitId))
        .reduce((sum, u) => sum + u.strength, 0),
    [eligibleLossUnitIds, selectedLossIds],
  );
  const requiredFeasible = maxFeasibleRemoval ?? lossCeiling;
  const lossSelectionValid =
    decisionKind !== "space.allocateLosses" ||
    (selectedLossStrength <= lossCeiling && selectedLossStrength === requiredFeasible);

  const toggleLossUnit = (unitId: UnitId) => {
    setSelectedLossIds((prev) =>
      prev.includes(unitId) ? prev.filter((id) => id !== unitId) : [...prev, unitId],
    );
  };

  return (
    <section
      class="sp-combat-stage sp-space-combat-stage"
      data-testid="space-combat-stage"
      data-kind={decisionKind}
      data-planet-id={planetId}
      aria-label={copy.title}
    >
      <header class="sp-combat-stage-head">
        <span class="sp-combat-kicker">{copy.title}</span>
        <strong>{planetId}</strong>
      </header>

      <p class="sp-muted">{copy.description}</p>

      {decisionKind === "space.declareBattle" && (
        <div class="sp-rule-note" data-testid="space-battle-exclusivity-note">
          {unifiedActive ? (
            <span>
              <strong>VAR-EO-08 Unified Battle:</strong> Fleet and Planetary Defense Base combat combine
              in a single unified orbital engagement.
            </span>
          ) : (
            <span>
              <strong>Step 3 / Step 4 Mutual Exclusivity:</strong> Declaring an open fleet battle
              precludes a separate Planetary Defense Base orbital attack in the same step (and vice versa).
            </span>
          )}
        </div>
      )}

      {decisionKind === "space.nameLeader" && (
        <div class="sp-chip-row" role="radiogroup" aria-label="Space fleet leader">
          <button
            type="button"
            role="radio"
            aria-checked={selectedLeaderId === null}
            class={`sp-btn-xs${selectedLeaderId === null ? " sp-selected" : ""}`}
            style="min-height:36px;min-width:36px;"
            onClick={() => setSelectedLeaderId(null)}
          >
            No Leader
          </button>
          {eligibleLeaderIds.map((opId) => {
            const def = resolveCharacterDef(catalog, { id: opId });
            const selected = selectedLeaderId === opId;
            return (
              <button
                key={opId}
                type="button"
                role="radio"
                aria-checked={selected}
                class={`sp-btn-xs${selected ? " sp-selected" : ""}`}
                style="min-height:36px;min-width:36px;"
                onClick={() => setSelectedLeaderId(opId)}
              >
                {def?.name ?? opId} (SLDR {def?.spaceLeadership ?? def?.leadership ?? 0})
              </button>
            );
          })}
        </div>
      )}

      {decisionKind === "space.combatPosture" && (
        <div class="sp-chip-row" role="radiogroup" aria-label="Space combat posture">
          {(["standard", "press", "evasive"] as const).map((p) => (
            <button
              key={p}
              type="button"
              role="radio"
              aria-checked={posture === p}
              class={`sp-btn-xs${posture === p ? " sp-selected" : ""}`}
              style="min-height:36px;min-width:36px;"
              onClick={() => setPosture(p)}
            >
              {p === "standard" ? "Standard" : p === "press" ? "Press (+1 col)" : "Evasive (−1 col)"}
            </button>
          ))}
        </div>
      )}

      {decisionKind === "space.allocateLosses" && (
        <div class="sp-loss-allocator" data-testid="space-loss-allocator">
          <p>
            Mandatory loss ceiling: <strong>{lossCeiling} SP</strong> · Required feasible removal:{" "}
            <strong>{requiredFeasible} SP</strong> · Selected: <strong>{selectedLossStrength} SP</strong>
          </p>
          <div class="sp-chip-row">
            {eligibleLossUnitIds.map((u) => {
              const checked = selectedLossIds.includes(u.unitId);
              return (
                <button
                  key={u.unitId}
                  type="button"
                  aria-pressed={checked}
                  class={`sp-btn-xs${checked ? " sp-selected" : ""}`}
                  style="min-height:36px;min-width:36px;"
                  onClick={() => toggleLossUnit(u.unitId)}
                >
                  {u.label} ({u.strength} SP)
                </button>
              );
            })}
          </div>
        </div>
      )}

      {decisionKind === "space.fleetDetachAttack" && (
        <div class="sp-rule-note" data-testid="fleet-detach-mandatory-note">
          Mandatory break-off detachment resolution — no decline option is permitted.
        </div>
      )}

      {spacePreview?.kind === "exact" && (
        <div class="sp-odds-summary" data-testid="space-combat-odds">
          <strong>
            {spacePreview.value.breakdown.title} · Col {spacePreview.value.finalColumnKey}
          </strong>
          <p class="sp-muted">
            Attacker {spacePreview.value.attackerLossRange[0]}–{spacePreview.value.attackerLossRange[1]} SP ·
            Defender {spacePreview.value.defenderLossRange[0]}–{spacePreview.value.defenderLossRange[1]} SP
          </p>
        </div>
      )}

      {spacePreview?.kind === "unknown" && (
        <p class="sp-muted" data-testid="space-combat-odds-unknown">
          Space combat odds unavailable ({spacePreview.reason}).
        </p>
      )}

      {rakePreview?.kind === "exact" && (
        <div class="sp-odds-summary" data-testid="raking-fire-odds">
          <strong>
            {rakePreview.value.breakdown.title} · Col {rakePreview.value.finalColumnKey}
          </strong>
          <p class="sp-muted">
            Target losses {rakePreview.value.targetLossRange[0]}–{rakePreview.value.targetLossRange[1]} SP ·
            Firer losses 0 SP
          </p>
        </div>
      )}

      <div class="sp-deploy-actions">
        {/* space.fleetDetachAttack has passLabel === null (mandatory break-off, NO decline button!) */}
        {passLabel !== null && onPass && (
          <button
            type="button"
            class="sp-btn-xs"
            data-testid="space-combat-pass-btn"
            style="min-height:36px;min-width:36px;"
            aria-disabled={disabled ? "true" : undefined}
            onClick={() => { if (!disabled) onPass(); }}
          >
            {passLabel}
          </button>
        )}
        <button
          type="button"
          class="sp-btn-primary"
          data-role={observed.viewerRole}
          style="min-height:36px;min-width:36px;"
          aria-disabled={disabled || !lossSelectionValid ? "true" : undefined}
          onClick={() => {
            if (disabled || !lossSelectionValid) return;
            onCommit?.({
              kind: decisionKind,
              planetId,
              ...(decisionKind === "space.nameLeader" ? { leaderId: selectedLeaderId } : {}),
              ...(decisionKind === "space.combatPosture" ? { posture } : {}),
              ...(decisionKind === "space.allocateLosses" ? { unitIds: selectedLossIds } : {}),
            });
          }}
        >
          {copy.commitLabel}
        </button>
      </div>
    </section>
  );
}
