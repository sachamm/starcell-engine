import { useMemo } from "preact/hooks";
import type { PublicCatalog } from "../../../core/client.js";
import type { PlanetId } from "../../../core/ids.js";
import type {
  ObservationEvent,
  ObservedHqImmutableFactV2,
  ObservedStateV2,
} from "../../../core/observation.js";
import { buildPublicBeliefOverlay } from "../../view-model/public-belief-overlay.js";

export interface HqIntelPanelProps {
  readonly observed: ObservedStateV2;
  readonly events: readonly ObservationEvent[];
  readonly catalog: PublicCatalog;
  readonly archivedHqFacts?: readonly ObservedHqImmutableFactV2[] | undefined;
  readonly activeSecretPlanetIds?: readonly PlanetId[] | undefined;
}

export function HqIntelPanel({
  observed,
  events,
  catalog,
  archivedHqFacts,
  activeSecretPlanetIds,
}: HqIntelPanelProps) {
  const overlay = useMemo(
    () =>
      buildPublicBeliefOverlay({
        observed,
        events,
        catalog,
        ...(archivedHqFacts !== undefined ? { archivedHqFacts } : {}),
        ...(activeSecretPlanetIds !== undefined ? { activeSecretPlanetIds } : {}),
      }),
    [observed, events, catalog, archivedHqFacts, activeSecretPlanetIds],
  );

  const planetNameById = useMemo(() => {
    const map = new Map<PlanetId, string>();
    for (const sys of catalog.systems) {
      for (const p of sys.planets) map.set(p.id, p.name);
    }
    return map;
  }, [catalog.systems]);

  // Owner-only cooldown & in-transit details (strictly Insurgent only!)
  const isOwner = observed.viewerRole === "insurgent" && observed.hq.mode !== "disabled" && observed.hq.role === "insurgent";
  const ownerCooldown = isOwner ? observed.hq.cooldownRemainingPlayerTurns : null;

  return (
    <section
      class="sp-section sp-hq-intel-panel"
      data-testid="hq-intel-panel"
      data-hq-mode={overlay.hqMode}
      data-viewer-role={overlay.viewerRole}
      aria-label="Hidden HQ Intelligence"
    >
      <header class="sp-force-store-head">
        <h3>Hidden HQ Intel</h3>
        <span class="sp-pill" data-testid="hq-status-badge">
          {!overlay.enabled
            ? "Disabled"
            : overlay.destroyed
              ? "Destroyed"
              : overlay.hqMode === "relocatable_extension"
                ? "Relocatable"
                : "Fixed Baseline"}
        </span>
      </header>

      <p class="sp-muted" data-testid="hq-intel-summary">
        {overlay.summary}
      </p>

      {isOwner && ownerCooldown !== null && (
        <div class="sp-chip-row" data-testid="hq-owner-cooldown">
          <span class="sp-private-badge">Only you can see this</span>
          <span class="sp-chip">
            Relocation Cooldown: {ownerCooldown} Player Turn{ownerCooldown === 1 ? "" : "s"}
          </span>
        </div>
      )}

      {isOwner && overlay.ownerInTransit !== null && (
        <div class="sp-assignment-warning" data-testid="hq-owner-in-transit-detail">
          <strong>Owner-Only HQ Transit Detail:</strong>{" "}
          {planetNameById.get(overlay.ownerInTransit.originPlanetId) ?? overlay.ownerInTransit.originPlanetId} →{" "}
          {planetNameById.get(overlay.ownerInTransit.destinationPlanetId) ?? overlay.ownerInTransit.destinationPlanetId}
          {overlay.ownerInTransit.departureDetected ? " · Departure Detected" : " · Departure Undetected"}
          {overlay.ownerInTransit.interruptedPendingCheckpoint ? " · Interrupted" : ""}
        </div>
      )}

      {overlay.excludedPlanetIds.length > 0 && (
        <div class="sp-hq-excluded" data-testid="hq-excluded-planets">
          <h4>Excluded Planets ({overlay.excludedPlanetIds.length})</h4>
          <div class="sp-chip-row">
            {overlay.excludedPlanetIds.map((pid) => (
              <span key={pid} class="sp-chip">
                {planetNameById.get(pid) ?? pid}
              </span>
            ))}
          </div>
        </div>
      )}

      <div class="sp-hq-facts" data-testid="hq-public-facts">
        <h4>Immutable Public Facts ({overlay.publicFacts.length})</h4>
        {overlay.publicFacts.length > 0 ? (
          <ul class="sp-orders-effects">
            {overlay.publicFacts.map((fact) => (
              <li key={fact.id} data-fact-kind={fact.kind}>
                <small>T{fact.turn}</small> · {fact.text}
              </li>
            ))}
          </ul>
        ) : (
          <p class="sp-muted">No public HQ facts recorded yet.</p>
        )}
      </div>

      {overlay.candidateSites.length > 0 && (
        <details data-testid="hq-candidate-sites">
          <summary>
            Publicly Eligible Sites ({overlay.candidateSites.filter((c) => !c.excluded).length} active)
          </summary>
          <ul class="sp-orders-effects">
            {overlay.candidateSites.map((site) => (
              <li key={site.environId} data-status={site.status}>
                {site.planetName} · {site.environName} ({site.status})
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
