import { useMemo, useState } from "preact/hooks";
import { resolveCharacterDef } from "../../../core/character-resolve.js";
import type { PublicCatalog } from "../../../core/client.js";
import type { EntityId, OperativeId, UnitId } from "../../../core/ids.js";
import type { ObservedStateV2 } from "../../../core/observation.js";
import type { ObservedRevealedUnit } from "../../../core/projection/types.js";
import { resolveEffectiveUnitTemplate } from "../../../core/unit-resolve.js";

export type CarrierDecisionKind =
  | "space.loadTransport"
  | "space.unloadTransport"
  | "space.transferCharacters";

export interface PreMoveLedgerView {
  readonly loadedPairKeys?: readonly string[] | undefined;
  readonly unloadedPairKeysAtBoundary?: readonly string[] | undefined;
  readonly visitedTransferTargetsByOperative?: Readonly<Record<OperativeId, readonly EntityId[]>> | undefined;
}

export interface CarrierManifestBoardProps {
  readonly observed: ObservedStateV2;
  readonly catalog: PublicCatalog;
  readonly decisionKind: CarrierDecisionKind;
  readonly candidateCarriers: readonly ObservedRevealedUnit[];
  readonly candidateCargoUnits?: readonly ObservedRevealedUnit[] | undefined;
  readonly transferOperativeIds?: readonly OperativeId[] | undefined;
  readonly transferSovereignIds?: readonly EntityId[] | undefined;
  readonly transferTargets?: readonly { readonly id: EntityId; readonly label: string }[] | undefined;
  readonly preMoveLedger?: PreMoveLedgerView | undefined;
  readonly disabled?: boolean | undefined;
  readonly onCommitPair?: (carrierUnitId: UnitId, cargoUnitId: UnitId) => void;
  readonly onCommitTransfer?: (characterId: EntityId, targetId: EntityId) => void;
  readonly onDone?: () => void;
}

export function CarrierManifestBoard({
  observed,
  catalog,
  decisionKind,
  candidateCarriers,
  candidateCargoUnits = [],
  transferOperativeIds = [],
  transferSovereignIds = [],
  transferTargets = [],
  preMoveLedger,
  disabled = false,
  onCommitPair,
  onCommitTransfer,
  onDone,
}: CarrierManifestBoardProps) {
  const unitTplById = useMemo(
    () => new Map(catalog.units.map((u) => [u.id, resolveEffectiveUnitTemplate(u, "province")])),
    [catalog.units],
  );

  // Surface-capable carrier filter: environCombat >= 1
  const surfaceCapableCarriers = useMemo(
    () =>
      candidateCarriers.filter((u) => {
        const tpl = unitTplById.get(u.templateId);
        const effEnvCombat = tpl?.environCombat ?? u.environCombat;
        return effEnvCombat >= 1;
      }),
    [candidateCarriers, unitTplById],
  );

  const [selectedCarrierId, setSelectedCarrierId] = useState<UnitId>(
    surfaceCapableCarriers[0]?.unitId ?? "",
  );
  const [selectedCargoId, setSelectedCargoId] = useState<UnitId>(
    candidateCargoUnits[0]?.unitId ?? "",
  );
  const [selectedCharId, setSelectedCharId] = useState<EntityId>(
    transferOperativeIds[0] ?? transferSovereignIds[0] ?? "",
  );
  const [selectedTargetId, setSelectedTargetId] = useState<EntityId>(
    transferTargets[0]?.id ?? "",
  );

  const loadedPairs = useMemo(
    () => new Set(preMoveLedger?.loadedPairKeys ?? []),
    [preMoveLedger?.loadedPairKeys],
  );
  const visitedTargetsForChar = useMemo(
    () => new Set(preMoveLedger?.visitedTransferTargetsByOperative?.[selectedCharId] ?? []),
    [preMoveLedger?.visitedTransferTargetsByOperative, selectedCharId],
  );

  if (decisionKind === "space.transferCharacters") {
    const sovereignById = new Map((catalog.sovereigns ?? []).map((s) => [s.id, s]));
    return (
      <section
        class="sp-section sp-carrier-manifest"
        data-testid="carrier-manifest-board"
        data-kind="space.transferCharacters"
        aria-label="Transfer Character Attachments"
      >
        <h3>Transfer Character &amp; Sovereign Attachments</h3>
        <div class="sp-chip-row" role="radiogroup" aria-label="Character to transfer">
          {transferOperativeIds.map((opId) => {
            const def = resolveCharacterDef(catalog, { id: opId });
            const active = selectedCharId === opId;
            return (
              <button
                key={opId}
                type="button"
                role="radio"
                aria-checked={active}
                class={`sp-btn-xs${active ? " sp-selected" : ""}`}
                style="min-height:36px;min-width:36px;"
                onClick={() => setSelectedCharId(opId)}
              >
                {def?.name ?? opId}
              </button>
            );
          })}
          {transferSovereignIds.map((sovId) => {
            const def = sovereignById.get(sovId);
            const active = selectedCharId === sovId;
            return (
              <button
                key={sovId}
                type="button"
                role="radio"
                aria-checked={active}
                class={`sp-btn-xs${active ? " sp-selected" : ""}`}
                style="min-height:36px;min-width:36px;"
                onClick={() => setSelectedCharId(sovId)}
              >
                {def?.name ?? sovId} (Sovereign)
              </button>
            );
          })}
        </div>

        <div class="sp-chip-row" role="radiogroup" aria-label="Attachment target">
          {transferTargets.map((target) => {
            const active = selectedTargetId === target.id;
            const visited = visitedTargetsForChar.has(target.id);
            return (
              <button
                key={target.id}
                type="button"
                role="radio"
                aria-checked={active}
                aria-disabled={disabled || visited ? "true" : undefined}
                class={`sp-btn-xs${active ? " sp-selected" : ""}`}
                style="min-height:36px;min-width:36px;"
                onClick={() => {
                  if (!disabled && !visited) setSelectedTargetId(target.id);
                }}
              >
                {target.label}
                {visited && <span class="sp-pill" data-testid="premove-visited-badge"> · Visited</span>}
              </button>
            );
          })}
        </div>

        <div class="sp-deploy-actions">
          {onDone && (
            <button
              type="button"
              class="sp-btn-xs"
              style="min-height:36px;min-width:36px;"
              onClick={onDone}
            >
              Keep Character Assignments
            </button>
          )}
          <button
            type="button"
            class="sp-btn-primary"
            data-role={observed.viewerRole}
            style="min-height:36px;min-width:36px;"
            aria-disabled={
              disabled || !selectedCharId || !selectedTargetId || visitedTargetsForChar.has(selectedTargetId)
                ? "true"
                : undefined
            }
            onClick={() => {
              if (disabled || !selectedCharId || !selectedTargetId || visitedTargetsForChar.has(selectedTargetId)) return;
              onCommitTransfer?.(selectedCharId, selectedTargetId);
            }}
          >
            Transfer Attachment
          </button>
        </div>
      </section>
    );
  }

  return (
    <section
      class="sp-section sp-carrier-manifest"
      data-testid="carrier-manifest-board"
      data-kind={decisionKind}
      aria-label={decisionKind === "space.loadTransport" ? "Load Carrier Transport" : "Unload Carrier Transport"}
    >
      <h3>{decisionKind === "space.loadTransport" ? "Load Ground Cargo Aboard Carrier" : "Unload Ground Cargo"}</h3>
      <p class="sp-muted">
        Only surface-capable carriers (Environ Combat &ge; 1) are eligible to load or unload ground units.
      </p>

      <div class="sp-chip-row" role="radiogroup" aria-label="Surface-capable carriers">
        {surfaceCapableCarriers.map((carrier) => {
          const tpl = unitTplById.get(carrier.templateId);
          const active = selectedCarrierId === carrier.unitId;
          const pairKey = `${carrier.unitId}::${selectedCargoId}`;
          const loadedBadge = loadedPairs.has(pairKey);
          return (
            <button
              key={carrier.unitId}
              type="button"
              role="radio"
              aria-checked={active}
              class={`sp-force-card${active ? " sp-selected" : ""}`}
              style="min-height:36px;min-width:36px;"
              onClick={() => setSelectedCarrierId(carrier.unitId)}
            >
              <strong>{tpl?.name ?? carrier.templateId}</strong>
              <span class="sp-muted">
                {carrier.environCombat}E / {carrier.spaceCombat ?? tpl?.spaceCombat ?? 0}S
                {loadedBadge && (
                  <span class="sp-pill" data-testid="premove-loaded-pair-badge"> · Loaded Pair</span>
                )}
              </span>
            </button>
          );
        })}
        {surfaceCapableCarriers.length === 0 && (
          <span class="sp-muted">No surface-capable carriers available.</span>
        )}
      </div>

      <div class="sp-chip-row" role="radiogroup" aria-label="Cargo units">
        {candidateCargoUnits.map((cargo) => {
          const tpl = unitTplById.get(cargo.templateId);
          const active = selectedCargoId === cargo.unitId;
          return (
            <button
              key={cargo.unitId}
              type="button"
              role="radio"
              aria-checked={active}
              class={`sp-btn-xs${active ? " sp-selected" : ""}`}
              style="min-height:36px;min-width:36px;"
              onClick={() => setSelectedCargoId(cargo.unitId)}
            >
              {tpl?.name ?? cargo.templateId} ({cargo.environCombat}E)
            </button>
          );
        })}
      </div>

      <div class="sp-deploy-actions">
        {onDone && (
          <button
            type="button"
            class="sp-btn-xs"
            style="min-height:36px;min-width:36px;"
            onClick={onDone}
          >
            {decisionKind === "space.loadTransport" ? "Done Loading" : "Done Unloading"}
          </button>
        )}
        <button
          type="button"
          class="sp-btn-primary"
          data-role={observed.viewerRole}
          style="min-height:36px;min-width:36px;"
          aria-disabled={disabled || !selectedCarrierId || !selectedCargoId ? "true" : undefined}
          onClick={() => {
            if (disabled || !selectedCarrierId || !selectedCargoId) return;
            onCommitPair?.(selectedCarrierId, selectedCargoId);
          }}
        >
          {decisionKind === "space.loadTransport" ? "Load Cargo Unit" : "Unload Cargo Unit"}
        </button>
      </div>
    </section>
  );
}
