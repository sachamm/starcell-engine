import { useMemo, useState } from "preact/hooks";
import type { ObservedState, PublicCatalog } from "../../../core/client.js";
import type { EnvironId, PlanetId, PossessionId } from "../../../core/ids.js";
import type { ObservedStateV2 } from "../../../core/observation.js";
import { createRulesQuerySet } from "../../../rules/queries/index.js";
import {
  previewHqDisclosure,
  previewHqRelocation,
  previewHqSweep,
} from "../../../rules/queries/province-queries.js";
import { isEnvironPubliclyHqEligibleForSweepFromCatalog } from "../../view-model/public-belief-overlay.js";

export type HqSweepDecisionKind = "hq.setupSelect" | "hq.initiateRelocation" | "hq.sweep";

/**
 * Pure helper enforcing RULES_SPEC_T2: `hq.sweep` in `"military"` mode strictly
 * permits ZERO declared items; `"character"` mode permits non-inoperative items.
 */
export function filterHqSweepEligibleItems(
  mode: "character" | "military",
  candidateItemIds: readonly PossessionId[],
  inoperativePossessionIds: readonly PossessionId[] = [],
): readonly PossessionId[] {
  if (mode === "military") return [];
  const inop = new Set(inoperativePossessionIds);
  return candidateItemIds.filter((id) => !inop.has(id));
}

export interface HqSweepBoardProps {
  readonly observed: ObservedStateV2;
  readonly observedLegacy?: ObservedState | undefined;
  readonly catalog: PublicCatalog;
  readonly decisionKind: HqSweepDecisionKind;
  readonly eligibleEnvironIds: readonly EnvironId[];
  readonly rawSearchStrength?: number | undefined;
  readonly candidateItemIds?: readonly PossessionId[] | undefined;
  readonly hasEligibleOwnerTransport?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly onCommitSetup?: (environId: EnvironId) => void;
  readonly onCommitRelocation?: (destinationEnvironId: EnvironId) => void;
  readonly onCommitSweep?: (payload: {
    readonly environId: EnvironId;
    readonly mode: "character" | "military";
    readonly declaredItemIds: readonly PossessionId[];
  }) => void;
  readonly onSkip?: () => void;
}

export function HqSweepBoard({
  observed,
  observedLegacy,
  catalog,
  decisionKind,
  eligibleEnvironIds,
  rawSearchStrength = 2,
  candidateItemIds = [],
  hasEligibleOwnerTransport = true,
  disabled = false,
  onCommitSetup,
  onCommitRelocation,
  onCommitSweep,
  onSkip,
}: HqSweepBoardProps) {
  const [selectedEnvironId, setSelectedEnvironId] = useState<EnvironId>(
    eligibleEnvironIds[0] ?? "",
  );
  const [sweepMode, setSweepMode] = useState<"character" | "military">("character");
  const [declaredItemIds, setDeclaredItemIds] = useState<readonly PossessionId[]>([]);
  const [ownerConfirmed, setOwnerConfirmed] = useState<boolean>(false);

  const queries = useMemo(() => createRulesQuerySet(), []);

  const envLookup = useMemo(() => {
    const map = new Map<
      EnvironId,
      {
        readonly systemId: string;
        readonly planetId: PlanetId;
        readonly planetName: string;
        readonly environName: string;
        readonly hidingCapacity: number;
        readonly searchModifier: number;
      }
    >();
    for (const sys of catalog.systems) {
      for (const p of sys.planets) {
        for (const e of p.environs) {
          map.set(e.id, {
            systemId: sys.id,
            planetId: p.id,
            planetName: p.name,
            environName: e.name,
            hidingCapacity: e.hidingCapacity ?? 0,
            searchModifier: e.searchModifier ?? 0,
          });
        }
      }
    }
    return map;
  }, [catalog.systems]);

  const activeEnv = envLookup.get(selectedEnvironId);

  const setupControlPreview = useMemo(() => {
    if (decisionKind !== "hq.setupSelect" || !activeEnv) return null;
    const viewForQuery: ObservedState =
      observedLegacy ?? (observed as unknown as ObservedState);
    return queries.explainPlanetControl(viewForQuery, catalog, activeEnv.planetId);
  }, [decisionKind, activeEnv, observedLegacy, observed, queries, catalog]);

  const hqMode = catalog.ruleset.hqMode ?? "disabled";
  const isOwner = observed.viewerRole === "insurgent" && observed.hq.mode !== "disabled" && observed.hq.role === "insurgent";

  const relocationPreview = useMemo(() => {
    if (decisionKind !== "hq.initiateRelocation") return null;
    const cooldown = isOwner ? observed.hq.cooldownRemainingPlayerTurns : 0;
    const balance = isOwner ? (observed.hq.privateBalance ?? 0) : 0;
    const alreadyInTransit = isOwner && (observed.hq.inTransitDetail != null || observed.hq.inTransit != null);
    return previewHqRelocation({
      viewerRole: observed.viewerRole,
      hqMode,
      tier: "province",
      hqDestroyed: observed.hq.mode !== "disabled" && observed.hq.destroyed,
      alreadyInTransit,
      isStartOfInsurgentCharacterMovement: true,
      cooldownRemainingPlayerTurns: cooldown,
      insurgentPrivateBalance: balance,
      destinationEligible: selectedEnvironId.length > 0,
      hasEligibleOwnerTransport,
    });
  }, [decisionKind, isOwner, observed, hqMode, selectedEnvironId, hasEligibleOwnerTransport]);

  const disclosurePreview = useMemo(() => {
    if (decisionKind !== "hq.initiateRelocation" || !isOwner) return null;
    return previewHqDisclosure({
      kind: "relocation",
      viewerRole: observed.viewerRole,
      hqMode,
      wasPreviouslyRevealed: observed.hq.hqRevealed,
      departureOutcome: { kind: "undetected" },
      arrivalOutcome: { kind: "undetected" },
      courierOutcome: "undamaged",
      destinationRecheckPassed: true,
    });
  }, [decisionKind, isOwner, observed, hqMode]);

  const sweepItems = useMemo(
    () => filterHqSweepEligibleItems(sweepMode, candidateItemIds, observed.inoperativePossessionIds ?? []),
    [sweepMode, candidateItemIds, observed.inoperativePossessionIds],
  );

  const sweepPreview = useMemo(() => {
    if (decisionKind !== "hq.sweep" || !activeEnv) return null;
    const publiclyEligible = isEnvironPubliclyHqEligibleForSweepFromCatalog(
      catalog,
      activeEnv.systemId,
      activeEnv.planetId,
      selectedEnvironId,
    );
    return previewHqSweep({
      environId: selectedEnvironId,
      isPubliclyHqEligible: publiclyEligible,
      environHidingCapacity: activeEnv.hidingCapacity,
      environSearchModifier: activeEnv.searchModifier,
      rawSearchStrength,
      mode: sweepMode,
      ...(catalog.ruleset.tableOverrides !== undefined
        ? { tableOverrides: catalog.ruleset.tableOverrides }
        : {}),
    });
  }, [decisionKind, activeEnv, catalog, selectedEnvironId, rawSearchStrength, sweepMode]);

  if (decisionKind === "hq.setupSelect") {
    return (
      <section
        class="sp-section sp-hq-sweep-board"
        data-testid="hq-sweep-board"
        data-kind="hq.setupSelect"
        aria-label="Select Secret Hidden HQ"
      >
        <h3>Select Initial Hidden HQ Location</h3>
        <label class="sp-field-row">
          <span>HQ Environ</span>
          <select
            aria-label="Select initial HQ environ"
            value={selectedEnvironId}
            disabled={disabled}
            style="min-height:36px;"
            onChange={(e) => setSelectedEnvironId(e.currentTarget.value)}
          >
            {eligibleEnvironIds.map((envId) => {
              const info = envLookup.get(envId);
              return (
                <option key={envId} value={envId}>
                  {info ? `${info.planetName} · ${info.environName}` : envId}
                </option>
              );
            })}
          </select>
        </label>

        {setupControlPreview?.kind === "exact" && (
          <div class="sp-odds-summary" data-testid="hq-setup-planet-control">
            <strong>Planet Control: {setupControlPreview.value.controlState}</strong>
            <p class="sp-muted">Controller: {setupControlPreview.value.actualController}</p>
          </div>
        )}

        <div class="sp-deploy-actions">
          <button
            type="button"
            class="sp-btn-primary"
            data-role={observed.viewerRole}
            style="min-height:36px;min-width:36px;"
            aria-disabled={disabled || !selectedEnvironId ? "true" : undefined}
            onClick={() => {
              if (!disabled && selectedEnvironId) onCommitSetup?.(selectedEnvironId);
            }}
          >
            Confirm Secret HQ Location
          </button>
        </div>
      </section>
    );
  }

  if (decisionKind === "hq.initiateRelocation") {
    const canRelocate =
      !disabled &&
      ownerConfirmed &&
      relocationPreview?.kind === "exact" &&
      relocationPreview.value.eligible;

    return (
      <section
        class="sp-section sp-hq-sweep-board"
        data-testid="hq-sweep-board"
        data-kind="hq.initiateRelocation"
        aria-label="Initiate Hidden HQ Relocation"
      >
        <h3>Initiate Hidden HQ Relocation</h3>
        <label class="sp-field-row">
          <span>Destination Environ</span>
          <select
            aria-label="HQ relocation destination environ"
            value={selectedEnvironId}
            disabled={disabled}
            style="min-height:36px;"
            onChange={(e) => setSelectedEnvironId(e.currentTarget.value)}
          >
            {eligibleEnvironIds.map((envId) => {
              const info = envLookup.get(envId);
              return (
                <option key={envId} value={envId}>
                  {info ? `${info.planetName} · ${info.environName}` : envId}
                </option>
              );
            })}
          </select>
        </label>

        {relocationPreview?.kind === "exact" && (
          <div class="sp-odds-summary" data-testid="hq-relocation-preview">
            <strong>
              {relocationPreview.value.breakdown.title} ({relocationPreview.value.cost}{" "}
              {relocationPreview.value.currencyLabel})
            </strong>
            <p class="sp-muted">{relocationPreview.value.breakdown.finalColumnOrTarget}</p>
          </div>
        )}

        {disclosurePreview?.kind === "exact" && (
          <div class="sp-rule-note" data-testid="hq-relocation-disclosure">
            <span class="sp-private-badge">Only you can see this</span>{" "}
            <span>{disclosurePreview.value.summary}</span>
          </div>
        )}

        {isOwner && (
          <label class="sp-checkbox-row" data-testid="hq-relocation-confirm">
            <input
              type="checkbox"
              checked={ownerConfirmed}
              disabled={disabled}
              onChange={(e) => setOwnerConfirmed(e.currentTarget.checked)}
            />
            <span>I confirm spending non-refundable relocation FP (owner-only action).</span>
          </label>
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
              Keep Current HQ
            </button>
          )}
          <button
            type="button"
            class="sp-btn-primary"
            data-role={observed.viewerRole}
            style="min-height:36px;min-width:36px;"
            aria-disabled={!canRelocate ? "true" : undefined}
            onClick={() => {
              if (canRelocate && selectedEnvironId) onCommitRelocation?.(selectedEnvironId);
            }}
          >
            Initiate Relocation
          </button>
        </div>
      </section>
    );
  }

  return (
    <section
      class="sp-section sp-hq-sweep-board"
      data-testid="hq-sweep-board"
      data-kind="hq.sweep"
      aria-label="Hidden HQ Sweep"
    >
      <h3>Public Hidden HQ Sweep</h3>

      <label class="sp-field-row">
        <span>Target Environ</span>
        <select
          aria-label="Target environ for HQ sweep"
          value={selectedEnvironId}
          disabled={disabled}
          style="min-height:36px;"
          onChange={(e) => setSelectedEnvironId(e.currentTarget.value)}
        >
          {eligibleEnvironIds.map((envId) => {
            const info = envLookup.get(envId);
            return (
              <option key={envId} value={envId}>
                {info ? `${info.planetName} · ${info.environName}` : envId}
              </option>
            );
          })}
        </select>
      </label>

      <div class="sp-chip-row" role="radiogroup" aria-label="HQ sweep search mode">
        {(
          [
            ["character", "Character Search"],
            ["military", "Military Sweep"],
          ] as const
        ).map(([m, label]) => (
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={sweepMode === m}
            class={`sp-btn-xs${sweepMode === m ? " sp-selected" : ""}`}
            style="min-height:36px;min-width:36px;"
            onClick={() => {
              setSweepMode(m);
              if (m === "military") setDeclaredItemIds([]);
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {sweepMode === "character" && sweepItems.length > 0 && (
        <fieldset class="sp-inline-items" data-testid="hq-sweep-items">
          <legend>Declared Search Items (Character Mode Only)</legend>
          <div class="sp-chip-row">
            {sweepItems.map((itemId) => {
              const def = catalog.possessions.find((p) => p.id === itemId);
              const checked = declaredItemIds.includes(itemId);
              return (
                <button
                  key={itemId}
                  type="button"
                  aria-pressed={checked}
                  class={`sp-btn-xs${checked ? " sp-selected" : ""}`}
                  style="min-height:36px;min-width:36px;"
                  onClick={() =>
                    setDeclaredItemIds((prev) =>
                      prev.includes(itemId) ? prev.filter((x) => x !== itemId) : [...prev, itemId],
                    )
                  }
                >
                  {def?.name ?? itemId}
                </button>
              );
            })}
          </div>
        </fieldset>
      )}

      {sweepPreview?.kind === "exact" && (
        <div class="sp-odds-summary" data-testid="hq-sweep-odds">
          <strong>{sweepPreview.value.breakdown.title}</strong>
          <p class="sp-muted">
            {sweepPreview.value.breakdown.finalColumnOrTarget} · Effective Hiding{" "}
            {sweepPreview.value.effectiveHiding} · Search Value{" "}
            {sweepPreview.value.effectiveSearchValue}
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
            Skip HQ Sweep
          </button>
        )}
        <button
          type="button"
          class="sp-btn-primary"
          data-role={observed.viewerRole}
          style="min-height:36px;min-width:36px;"
          aria-disabled={disabled || !selectedEnvironId ? "true" : undefined}
          onClick={() => {
            if (disabled || !selectedEnvironId) return;
            onCommitSweep?.({
              environId: selectedEnvironId,
              mode: sweepMode,
              declaredItemIds: sweepMode === "military" ? [] : declaredItemIds,
            });
          }}
        >
          Execute HQ Sweep
        </button>
      </div>
    </section>
  );
}
