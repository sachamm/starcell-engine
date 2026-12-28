import type { EventLogEntry, ObservedState, PublicCatalog } from "../../../core/client.js";
import type { PlanetControlExplanation, RulesQuerySet } from "../../../rules/queries/types.js";
import { formatOperativeLaneLabel } from "../../view-model/list-view.js";
import {
  formatExposureWarnings,
  formatHealingReadinessBadge,
  formatPlanetControlLifecycle,
  partitionEnvironOperativeLanes,
} from "../../view-model/odds-card.js";
import { resolveBeatDisplaySummary, type PlaybackLogEntry } from "../../view-model/playback.js";

export type RightPanelTab = "inspect" | "roster" | "log";

export interface RightPanelProps {
  readonly openMobile: boolean;
  readonly activeTab: RightPanelTab;
  readonly onSelectTab: (tab: RightPanelTab) => void;
  readonly observed: ObservedState;
  readonly catalog: PublicCatalog;
  readonly queries?: RulesQuerySet | null;
  readonly selectedPlanetId: string;
  readonly selectedEnvironId: string;
  readonly playbackLog: readonly PlaybackLogEntry[];
  readonly seededEvents: readonly EventLogEntry[];
}

function buildPlanetControlExplanation(
  observed: ObservedState,
  catalog: PublicCatalog,
  planetId: string,
): { readonly explanation: PlanetControlExplanation; readonly popularSurgeActive: boolean } | null {
  const planet = (observed.planets ?? []).find((p) => p.id === planetId);
  if (planet === undefined) {
    return null;
  }
  const sysPlanet = catalog.systems[0]?.planets.find((p) => p.id === planetId);
  const popularSurgeActive = planet.popularSurgeEnvironId !== null;
  const baseResourceSum =
    sysPlanet?.environs.reduce((sum, env) => sum + env.resourceRating, 0) ?? 3;
  // Derive rebellion yield directly from planet control / popular_surge state (never hardcoded 0 FP)
  const estimatedRebellionYieldFp = popularSurgeActive
    ? baseResourceSum
    : planet.loyalty === -2
      ? baseResourceSum
      : Math.max(1, Math.floor(baseResourceSum / 2));

  const nextTransitionRequirements: string[] = [];
  if (planet.controlState === "hegemony_controlled") {
    nextTransitionRequirements.push("Shift loyalty to Unrest (-2) via Diplomacy/Coup.");
    nextTransitionRequirements.push("Complete Start Rebellion (R) to enter Rebellion.");
  } else if (planet.controlState === "rebellion") {
    nextTransitionRequirements.push("Keep Defense Base UP and clear all Hegemony military units.");
    nextTransitionRequirements.push("Transitions to Insurgent Controlled at Game Turn Interphase.");
  } else if (planet.controlState === "insurgent_controlled") {
    nextTransitionRequirements.push("Hegemony must complete Stop Rebellion (2 R) to contest control.");
  } else {
    nextTransitionRequirements.push("Instant transition to Hegemony Controlled if only Hegemony military occupies planet.");
  }

  const nextBaseRepairParity =
    planet.actualController === "insurgent" || planet.controlState === "rebellion"
      ? "odd"
      : planet.actualController === "hegemony"
        ? "even"
        : null;

  return {
    popularSurgeActive,
    explanation: {
      planetId: planet.id,
      controlState: planet.controlState,
      actualController: planet.actualController,
      loyalty: planet.loyalty,
      loyaltyLocked:
        planet.controlState === "rebellion" || planet.controlState === "insurgent_controlled",
      nextTransitionRequirements,
      nextBaseRepairParity,
      estimatedRebellionYieldFp,
    },
  };
}

export function RightPanel({
  openMobile,
  activeTab,
  onSelectTab,
  observed,
  catalog,
  queries = null,
  selectedPlanetId,
  selectedEnvironId,
  playbackLog,
  seededEvents,
}: RightPanelProps) {
  const planets = observed.planets ?? [];
  const planet = planets.find((p) => p.id === selectedPlanetId) ?? planets[0];
  const environ =
    planet?.environs.find((e) => e.id === selectedEnvironId) ?? planet?.environs[0];

  const charNameById = new Map(catalog.characters.map((c) => [c.id, c.name]));
  const itemNameById = new Map(catalog.possessions.map((p) => [p.id, p.name]));
  const sysPlanet = catalog.systems[0]?.planets.find((p) => p.id === planet?.id);
  const sysEnv = sysPlanet?.environs.find((e) => e.id === environ?.id);

  const liveControlPreview =
    planet !== undefined && queries !== null
      ? queries.explainPlanetControl(observed, catalog, planet.id)
      : null;
  const controlInfo =
    planet !== undefined
      ? liveControlPreview !== null && liveControlPreview.kind === "exact"
        ? {
            explanation: liveControlPreview.value,
            popularSurgeActive: planet.popularSurgeEnvironId != null,
          }
        : buildPlanetControlExplanation(observed, catalog, planet.id)
      : null;
  const lifecycle =
    controlInfo !== null
      ? formatPlanetControlLifecycle(controlInfo.explanation, controlInfo.popularSurgeActive)
      : null;

  const lanes =
    environ !== undefined
      ? partitionEnvironOperativeLanes(environ.operatives)
      : { withMilitary: [], missionReady: [], prisoners: [] };

  const hasDetectedMissionStack = lanes.missionReady.some((op) => op.detected);
  const exposureWarnings = formatExposureWarnings({
    becomesDetected: false,
    clearsDetected: !hasDetectedMissionStack,
    contagionRisk: hasDetectedMissionStack,
    reactionEligible: environ?.reactionStatus === "available",
    notes: [],
  });

  const allOperatives = planets.flatMap((p) =>
    p.environs.flatMap((e) =>
      e.operatives.map((op) => ({
        op,
        planetName: catalog.systems[0]?.planets.find((sp) => sp.id === p.id)?.name ?? p.id,
        environName:
          catalog.systems[0]?.planets
            .find((sp) => sp.id === p.id)
            ?.environs.find((se) => se.id === e.id)?.name ?? e.id,
      })),
    ),
  );

  return (
    <aside
      class={`sp-right-panel${openMobile ? " sp-right-panel-open" : ""}`}
      aria-label="Tactical Inspect, Roster, and Event Log"
    >
      <div class="sp-tabs" role="tablist" aria-label="Right panel sections">
        <button
          type="button"
          role="tab"
          class="sp-tab"
          aria-selected={activeTab === "inspect"}
          onClick={() => onSelectTab("inspect")}
        >
          Inspect
        </button>
        <button
          type="button"
          role="tab"
          class="sp-tab"
          aria-selected={activeTab === "roster"}
          onClick={() => onSelectTab("roster")}
        >
          Roster
        </button>
        <button
          type="button"
          role="tab"
          class="sp-tab"
          aria-selected={activeTab === "log"}
          onClick={() => onSelectTab("log")}
        >
          Log
        </button>
      </div>

      <div class="sp-panel-body">
        {activeTab === "inspect" && planet !== undefined && lifecycle !== null && (
          <>
            <section class="sp-section" aria-label="Planet Control Lifecycle">
              <h3>{`${sysPlanet?.name ?? planet.id} — Control Lifecycle`}</h3>
              <div class="sp-lifecycle">
                {lifecycle.steps.map((step) => (
                  <div
                    key={step.id}
                    class={`sp-lifecycle-step${step.active ? " sp-active" : ""}`}
                    aria-current={step.active ? "step" : undefined}
                  >
                    {step.label}
                  </div>
                ))}
              </div>
              <div>
                <strong>{lifecycle.controlledNowLabel}</strong>
              </div>
              <div class="sp-muted">
                {`Loyalty: ${lifecycle.loyaltyLabel}${lifecycle.loyaltyLocked ? " (Locked)" : ""}`}
              </div>
              <div class="sp-muted">{`Base Repair Parity: ${lifecycle.nextBaseRepairParityLabel}`}</div>
              <div data-testid="rebellion-yield-readout">
                <strong>{`Rebellion Yield: ${lifecycle.rebellionYieldLabel}`}</strong>
              </div>
              <ul class="sp-list-clean">
                {lifecycle.nextTransitionChecklist.map((req, idx) => (
                  <li key={idx} class="sp-muted">
                    {req}
                  </li>
                ))}
              </ul>
            </section>

            {environ !== undefined && (
              <section class="sp-section" aria-label="Environ Operative Lanes">
                <h3>{`${sysEnv?.name ?? environ.id} — Dual-Lane Stacks`}</h3>
                <div class="sp-muted">
                  {`Type: ${sysEnv?.environType ?? "urban"} · Size ${sysEnv?.size ?? 2} · Reaction: ${
                    environ.reactionStatus === "not_eligible" ? "not eligible" : environ.reactionStatus
                  }`}
                </div>

                <div class="sp-lane-grid">
                  <div class="sp-lane-box">
                    <span class="sp-lane-title">With Military</span>
                    {lanes.withMilitary.length === 0 ? (
                      <span class="sp-muted">None</span>
                    ) : (
                      lanes.withMilitary.map((op) => (
                        <div key={op.id} style="display:flex;justify-content:space-between;gap:6px;">
                          <span>{charNameById.get(op.id) ?? op.id}</span>
                          <span class="sp-muted">{op.wounds > 0 ? `${op.wounds}W` : "0W"}</span>
                        </div>
                      ))
                    )}
                  </div>

                  <div class="sp-lane-box">
                    <span class="sp-lane-title">Mission-Ready</span>
                    {lanes.missionReady.length === 0 ? (
                      <span class="sp-muted">None</span>
                    ) : (
                      lanes.missionReady.map((op) => {
                        const heal = formatHealingReadinessBadge({
                          operativeId: op.id,
                          eligibleForNaturalHealing: op.wounds > 0 && !op.actedThisTurn,
                          eligibleForActiveHealing: false,
                          reason:
                            op.wounds === 0
                              ? "Unwounded"
                              : op.actedThisTurn
                                ? "Already acted this turn"
                                : "Wounded and idle",
                        });
                        return (
                          <div
                            key={op.id}
                            style="display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap;"
                          >
                            <span>{charNameById.get(op.id) ?? op.id}</span>
                            <span class="sp-pill">{heal.label}</span>
                          </div>
                        );
                      })
                    )}
                  </div>
                  {lanes.prisoners.length > 0 && (
                    <div class="sp-lane-box">
                      <span class="sp-lane-title">Prisoners</span>
                      {lanes.prisoners.map((op) => (
                        <div key={op.id} style="display:flex;justify-content:space-between;gap:6px;">
                          <span>{charNameById.get(op.id) ?? op.id}</span>
                          <span class="sp-muted">{op.wounds > 0 ? `${op.wounds}W` : "0W"}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {exposureWarnings.length > 0 && (
                  <div class="sp-alert-banner" role="note">
                    <span class="sp-alert-icon" aria-hidden="true">!</span>
                    <div>
                      <strong>Exposure & Contagion:</strong> {exposureWarnings[0]}
                    </div>
                  </div>
                )}
              </section>
            )}
          </>
        )}

        {activeTab === "roster" && (
          <section class="sp-section" aria-label="Operative Roster">
            <h3>Active Operatives</h3>
            {allOperatives.map(({ op, planetName, environName }) => {
              const heal = formatHealingReadinessBadge({
                operativeId: op.id,
                eligibleForNaturalHealing: op.wounds > 0 && !op.actedThisTurn,
                eligibleForActiveHealing: false,
                reason:
                  op.wounds === 0
                    ? "Unwounded"
                    : op.actedThisTurn
                      ? "Acted this turn"
                      : "Wounded and idle",
              });
              return (
                <div key={op.id} class="sp-lane-box">
                  <div style="display:flex;justify-content:space-between;gap:6px;align-items:center;">
                    <strong>{charNameById.get(op.id) ?? op.id}</strong>
                    <span
                      class={
                        op.role === "insurgent"
                          ? "sp-chip sp-chip-insurgent"
                          : "sp-chip sp-chip-hegemony"
                      }
                    >
                      {op.role === "insurgent" ? "INS" : "HEG"}
                    </span>
                  </div>
                  <div class="sp-muted">{`${planetName} · ${environName}`}</div>
                  <div class="sp-chip-row">
                    <span class="sp-pill">{formatOperativeLaneLabel(op.lane)}</span>
                    <span class="sp-pill">{heal.label}</span>
                    <span class="sp-pill">{op.detected ? "Detected" : "Undetected"}</span>
                  </div>
                  {op.ownedPossessionIds !== null && op.ownedPossessionIds.length > 0 && (
                    <div style="margin-top:4px;display:flex;flex-wrap:wrap;gap:4px;align-items:center;">
                      <span class="sp-private-badge">Only you can see this</span>
                      {op.ownedPossessionIds.map((itemId) => (
                        <span key={itemId} class="sp-pill">
                          {itemNameById.get(itemId) ?? itemId}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </section>
        )}

        {activeTab === "log" && (
          <section class="sp-section" aria-label="Causal Event Log">
            <h3>Causal Event Log</h3>
            <ol class="sp-log-list" data-testid="causal-event-log">
              {seededEvents.map((ev) => {
                const displaySummary = resolveBeatDisplaySummary(
                  ev.kind,
                  ev.summary,
                  ev.data,
                  catalog,
                );
                return (
                  <li key={`seed_${ev.seq}`} class="sp-log-entry">
                    <div>
                      <strong>{`#${ev.seq} ${displaySummary}`}</strong>
                    </div>
                    <div class="sp-breadcrumb">{`${ev.phase} → #${ev.seq} ${ev.kind}`}</div>
                  </li>
                );
              })}
              {playbackLog.map((entry) => {
                const displaySummary = resolveBeatDisplaySummary(
                  entry.kind,
                  entry.summary,
                  entry.detail,
                  catalog,
                );
                return (
                  <li key={entry.beatId} class="sp-log-entry">
                    <div>
                      <strong>{displaySummary}</strong>
                    </div>
                    <div class="sp-breadcrumb">{entry.breadcrumb}</div>
                  </li>
                );
              })}
              {seededEvents.length === 0 && playbackLog.length === 0 && (
                <li class="sp-muted">No events recorded yet.</li>
              )}
            </ol>
          </section>
        )}
      </div>
    </aside>
  );
}
