import { useMemo, useState } from "preact/hooks";
import { resolveCharacterDef } from "../../../core/character-resolve.js";
import type { PublicCatalog } from "../../../core/client.js";
import type { PossessionId, SystemId, UnitId } from "../../../core/ids.js";
import type { ObservedDriftStackV2, ObservedStateV2 } from "../../../core/observation.js";
import { findShortestSpaceRoute, previewHyperjump } from "../../../rules/queries/province-queries.js";

export type SpaceMovementKind =
  | "space.move"
  | "space.hyperjump"
  | "space.recoverDrift"
  | "space.reorganizeOrbit";

export interface SpaceHyperjumpSubmission {
  readonly mover: {
    readonly kind: "unit" | "personal";
    readonly unitIds?: readonly UnitId[] | undefined;
    readonly declaredItemIds: readonly PossessionId[];
  };
  readonly fromSystemId: SystemId;
  readonly toSystemId: SystemId;
  readonly waypointSystemIds: readonly SystemId[];
  readonly useConcealedNav2?: boolean | undefined;
}

export interface SpaceMovementBoardProps {
  readonly observed: ObservedStateV2;
  readonly catalog: PublicCatalog;
  readonly decisionKind: SpaceMovementKind;
  readonly fromSystemId: SystemId;
  readonly defaultToSystemId?: SystemId | undefined;
  readonly stackNavigationRatings?: readonly number[] | undefined;
  readonly eligibleItemIds?: readonly PossessionId[] | undefined;
  readonly driftStack?: ObservedDriftStackV2 | null | undefined;
  readonly disabled?: boolean | undefined;
  readonly onCommitHyperjump?: (payload: SpaceHyperjumpSubmission) => void;
  readonly onCommitDriftRecovery?: (driftStackId: string) => void;
  readonly onCommitSimple?: () => void;
  readonly onPass?: () => void;
}

export function SpaceMovementBoard({
  observed,
  catalog,
  decisionKind,
  fromSystemId,
  defaultToSystemId,
  stackNavigationRatings = [2],
  eligibleItemIds = [],
  driftStack = null,
  disabled = false,
  onCommitHyperjump,
  onCommitDriftRecovery,
  onCommitSimple,
  onPass,
}: SpaceMovementBoardProps) {
  const [moverKind, setMoverKind] = useState<"unit" | "personal">("unit");
  const [toSystemId, setToSystemId] = useState<SystemId>(
    defaultToSystemId ?? catalog.systems.find((s) => s.id !== fromSystemId)?.id ?? fromSystemId,
  );
  const [waypointSystemIds, setWaypointSystemIds] = useState<readonly SystemId[]>([]);
  const [declaredItemIds, setDeclaredItemIds] = useState<readonly PossessionId[]>([]);
  const [useConcealedNav2, setUseConcealedNav2] = useState<boolean>(false);

  const inoperativeSet = useMemo(
    () => new Set(observed.inoperativePossessionIds ?? []),
    [observed.inoperativePossessionIds],
  );

  const usableItemIds = useMemo(
    () => eligibleItemIds.filter((id) => !inoperativeSet.has(id)),
    [eligibleItemIds, inoperativeSet],
  );

  const route = useMemo(
    () => findShortestSpaceRoute(catalog.systems, fromSystemId, toSystemId),
    [catalog.systems, fromSystemId, toSystemId],
  );

  const hyperjumpPreview = useMemo(() => {
    if (decisionKind !== "space.hyperjump") return null;
    return previewHyperjump({
      systems: catalog.systems,
      fromSystemId,
      toSystemId,
      stackNavigationRatings,
      useConcealedNav2,
      isIndependentPersonalTransport: moverKind === "personal",
    });
  }, [decisionKind, catalog.systems, fromSystemId, toSystemId, stackNavigationRatings, useConcealedNav2, moverKind]);

  const toggleItem = (id: PossessionId) => {
    setDeclaredItemIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const toggleWaypoint = (sysId: SystemId) => {
    setWaypointSystemIds((prev) =>
      prev.includes(sysId) ? prev.filter((x) => x !== sysId) : [...prev, sysId],
    );
  };

  if (decisionKind === "space.recoverDrift") {
    const activeDrift = driftStack ?? observed.driftStacks?.find((d) => d.role === observed.viewerRole) ?? null;
    return (
      <section
        class="sp-section sp-space-movement"
        data-testid="space-movement-board"
        data-kind="space.recoverDrift"
        aria-label="Compulsory Drift Recovery"
      >
        <h3>Compulsory Drift Recovery</h3>
        {activeDrift ? (
          <div class="sp-drift-manifest" data-testid="drift-recovery-manifest">
            <p class="sp-muted">
              Whole-entry recovery from <strong>{activeDrift.driftState}</strong> in {activeDrift.systemId}.
            </p>
            <div class="sp-chip-row">
              <span class="sp-chip">Military entries: {activeDrift.military.length}</span>
              <span class="sp-chip">Operatives: {activeDrift.operatives.length}</span>
              <span class="sp-chip">Transports: {activeDrift.transports?.length ?? 0}</span>
            </div>
            {activeDrift.operatives.length > 0 && (
              <div class="sp-chip-row">
                {activeDrift.operatives.map((op) => {
                  const def = resolveCharacterDef(catalog, op);
                  return (
                    <span key={op.id} class="sp-leader-badge">
                      {def?.name ?? op.id}
                    </span>
                  );
                })}
              </div>
            )}
            <div class="sp-deploy-actions">
              <button
                type="button"
                class="sp-btn-primary"
                data-role={observed.viewerRole}
                style="min-height:36px;min-width:36px;"
                aria-disabled={disabled ? "true" : undefined}
                onClick={() => {
                  if (!disabled) onCommitDriftRecovery?.(activeDrift.id);
                }}
              >
                Recover Drift Stack
              </button>
            </div>
          </div>
        ) : (
          <p class="sp-muted">No drift stack awaiting recovery.</p>
        )}
      </section>
    );
  }

  return (
    <section
      class="sp-section sp-space-movement"
      data-testid="space-movement-board"
      data-kind={decisionKind}
      aria-label="Space movement controls"
    >
      <header class="sp-force-store-head">
        <h3>
          {decisionKind === "space.hyperjump"
            ? "Hyperjump Navigation"
            : decisionKind === "space.reorganizeOrbit"
              ? "Reorganize Orbital Stacks"
              : "Interplanetary Movement"}
        </h3>
        <div class="sp-chip-row" role="radiogroup" aria-label="Mover type">
          {(["unit", "personal"] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              role="radio"
              aria-checked={moverKind === kind}
              class={`sp-btn-xs${moverKind === kind ? " sp-selected" : ""}`}
              style="min-height:36px;min-width:36px;"
              onClick={() => setMoverKind(kind)}
            >
              {kind === "unit" ? "Military Fleet" : "Personal Ship"}
            </button>
          ))}
        </div>
      </header>

      <label class="sp-field-row">
        <span>Destination System</span>
        <select
          aria-label="Destination star system"
          data-testid="space-destination-select"
          value={toSystemId}
          disabled={disabled}
          style="min-height:36px;"
          onChange={(e) => setToSystemId(e.currentTarget.value)}
        >
          {catalog.systems.map((sys) => (
            <option key={sys.id} value={sys.id}>
              {sys.name}
            </option>
          ))}
        </select>
      </label>

      {route.reachable && (
        <div class="sp-route-summary" data-testid="space-route-summary">
          <span class="sp-pill">
            Route: {route.path.join(" → ")} · Difficulty {route.totalDifficulty}
          </span>
        </div>
      )}

      {catalog.systems.length > 2 && (
        <div class="sp-waypoint-selector" data-testid="waypoint-tie-selector">
          <span class="sp-lane-title">Shortest-Path Waypoint Tie Selector</span>
          <div class="sp-chip-row">
            {catalog.systems
              .filter((s) => s.id !== fromSystemId && s.id !== toSystemId)
              .map((sys) => {
                const active = waypointSystemIds.includes(sys.id);
                return (
                  <button
                    key={sys.id}
                    type="button"
                    aria-pressed={active}
                    class={`sp-btn-xs${active ? " sp-selected" : ""}`}
                    style="min-height:36px;min-width:36px;"
                    onClick={() => toggleWaypoint(sys.id)}
                  >
                    {sys.name}
                  </button>
                );
              })}
          </div>
        </div>
      )}

      {decisionKind === "space.hyperjump" && (
        <>
          {moverKind === "unit" && observed.viewerRole === "hegemony" && (
            <label class="sp-checkbox-row">
              <input
                type="checkbox"
                checked={useConcealedNav2}
                disabled={disabled}
                onChange={(e) => setUseConcealedNav2(e.currentTarget.checked)}
              />
              <span>Use concealed Nav 2 (avoid temporary strength reveal)</span>
            </label>
          )}

          {usableItemIds.length > 0 && (
            <fieldset class="sp-inline-items" data-testid="hyperjump-inline-items">
              <legend>Declared Navigation Items (mover.declaredItemIds)</legend>
              <div class="sp-chip-row">
                {usableItemIds.map((itemId) => {
                  const def = catalog.possessions.find((p) => p.id === itemId);
                  const checked = declaredItemIds.includes(itemId);
                  return (
                    <button
                      key={itemId}
                      type="button"
                      aria-pressed={checked}
                      class={`sp-btn-xs${checked ? " sp-selected" : ""}`}
                      style="min-height:36px;min-width:36px;"
                      onClick={() => toggleItem(itemId)}
                    >
                      {def?.name ?? itemId}
                    </button>
                  );
                })}
              </div>
            </fieldset>
          )}

          {hyperjumpPreview?.kind === "exact" && (
            <div class="sp-odds-summary" data-testid="hyperjump-odds-preview">
              <strong>{hyperjumpPreview.value.breakdown.title}</strong>
              <p class="sp-muted">
                Arrival {hyperjumpPreview.value.arrivalProbability.numerator}/
                {hyperjumpPreview.value.arrivalProbability.denominator} · Minor Drift{" "}
                {hyperjumpPreview.value.minorDriftProbability.numerator}/
                {hyperjumpPreview.value.minorDriftProbability.denominator} · Deep Drift{" "}
                {hyperjumpPreview.value.deepDriftProbability.numerator}/
                {hyperjumpPreview.value.deepDriftProbability.denominator}
              </p>
              <small>{hyperjumpPreview.value.breakdown.finalColumnOrTarget}</small>
            </div>
          )}
        </>
      )}

      <div class="sp-deploy-actions">
        {onPass && (
          <button
            type="button"
            class="sp-btn-xs"
            style="min-height:36px;min-width:36px;"
            aria-disabled={disabled ? "true" : undefined}
            onClick={() => { if (!disabled) onPass(); }}
          >
            {decisionKind === "space.hyperjump" ? "Cancel Hyperjump" : "End Space Movement"}
          </button>
        )}
        <button
          type="button"
          class="sp-btn-primary"
          data-role={observed.viewerRole}
          style="min-height:36px;min-width:36px;"
          aria-disabled={disabled || !route.reachable ? "true" : undefined}
          onClick={() => {
            if (disabled || !route.reachable) return;
            if (decisionKind === "space.hyperjump") {
              onCommitHyperjump?.({
                mover: {
                  kind: moverKind,
                  declaredItemIds,
                },
                fromSystemId,
                toSystemId,
                waypointSystemIds,
                ...(useConcealedNav2 ? { useConcealedNav2: true } : {}),
              });
            } else {
              onCommitSimple?.();
            }
          }}
        >
          {decisionKind === "space.hyperjump"
            ? "Execute Hyperjump"
            : decisionKind === "space.reorganizeOrbit"
              ? "Confirm Orbit Reorganization"
              : "Commit Space Move"}
        </button>
      </div>
    </section>
  );
}
