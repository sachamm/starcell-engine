import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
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
import {
  buildCreatureTooltip,
  buildForceChipTooltip,
  buildOperativeTooltip,
  buildPossessionTooltip,
  buildSpeciesTooltip,
  buildTransportTooltip,
  buildUnitTooltip,
} from "../../view-model/rules-glossary.js";
import { Tooltip } from "./Tooltip.js";

export type RightPanelTab = "deploy" | "inspect" | "roster" | "log";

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
  readonly assetMap?: Readonly<Record<string, string>>;
  readonly tooltipsEnabled?: boolean;
  readonly highlightTarget?: boolean;
  readonly showDeployTab?: boolean;
  readonly deploymentTabContent?: ComponentChildren;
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
  assetMap = {},
  tooltipsEnabled = true,
  highlightTarget = false,
  showDeployTab = false,
  deploymentTabContent = null,
}: RightPanelProps) {
  const [rosterFilter, setRosterFilter] = useState<"all" | "friendly" | "enemy" | "detected" | "wounded">("all");
  const [logFilter, setLogFilter] = useState<"all" | "combat" | "missions" | "politics" | "movement">("all");

  const planets = observed.planets ?? [];
  const planet = planets.find((p) => p.id === selectedPlanetId) ?? planets[0];
  const environ =
    planet?.environs.find((e) => e.id === selectedEnvironId) ?? planet?.environs[0];

  const charById = new Map(catalog.characters.map((c) => [c.id, c]));
  const posById = new Map(catalog.possessions.map((p) => [p.id, p]));
  const unitById = new Map(catalog.units.map((u) => [u.id, u]));
  const trpById = new Map(catalog.transports.map((t) => [t.id, t]));
  const sysPlanet = catalog.systems[0]?.planets.find((p) => p.id === planet?.id);
  const sysEnv = sysPlanet?.environs.find((e) => e.id === environ?.id);
  const backdropUrl = sysPlanet?.assetRefs?.backdrop ? assetMap[sysPlanet.assetRefs.backdrop] : undefined;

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

  const creatureDef =
    sysEnv?.creatureId !== null && sysEnv?.creatureId !== undefined
      ? catalog.creatures.find((c) => c.id === sysEnv.creatureId)
      : undefined;
  const speciesDef =
    sysEnv?.localPopulaceProfileId !== undefined
      ? catalog.speciesProfiles.find((s) => s.id === sysEnv.localPopulaceProfileId)
      : undefined;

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

  const filteredOperatives = allOperatives.filter(({ op }) => {
    if (rosterFilter === "friendly") return op.role === observed.viewerRole;
    if (rosterFilter === "enemy") return op.role !== observed.viewerRole;
    if (rosterFilter === "detected") return op.detected;
    if (rosterFilter === "wounded") return op.wounds > 0;
    return true;
  });

  const matchesLogFilter = (kind: string): boolean => {
    if (logFilter === "all") return true;
    if (logFilter === "combat") return kind.includes("combat") || kind.includes("search") || kind.includes("fire") || kind.includes("wounded");
    if (logFilter === "missions") return kind.includes("mission") || kind.includes("camp") || kind.includes("possession");
    if (logFilter === "politics") return kind.includes("loyalty") || kind.includes("control") || kind.includes("rebellion") || kind.includes("surge") || kind.includes("pdb");
    return kind.includes("move") || kind.includes("detect") || kind.includes("reaction");
  };

  const concealedIcon = assetMap["assets/icons/status_concealed_stack.svg"];
  const detectedIcon = assetMap["assets/icons/status_detected.svg"];

  return (
    <aside
      class={`sp-right-panel${openMobile ? " sp-right-panel-open" : ""}${highlightTarget ? " sp-tutorial-spot" : ""}`}
      aria-label="Tactical Inspect, Roster, and Event Log"
    >
      <div class="sp-tabs" role="tablist" aria-label="Right panel sections">
        {showDeployTab && (
          <button
            type="button"
            role="tab"
            class="sp-tab"
            data-testid="right-tab-deploy"
            aria-selected={activeTab === "deploy"}
            onClick={() => onSelectTab("deploy")}
          >
            Deploy
          </button>
        )}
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
        {activeTab === "deploy" && showDeployTab && deploymentTabContent}
        {activeTab === "inspect" && planet !== undefined && lifecycle !== null && (
          <>
            <section class="sp-section" aria-label="Planet Control Lifecycle">
              {backdropUrl !== undefined && (
                <img src={backdropUrl} alt="" aria-hidden="true" class="sp-planet-backdrop" />
              )}
              <h3>{`${sysPlanet?.name ?? planet.id} — Control Lifecycle`}</h3>
              {sysPlanet?.description && (
                <p class="sp-muted" style="margin:0;font-size:12px;">{sysPlanet.description}</p>
              )}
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
                  {`Type: ${sysEnv?.environType ?? "urban"} · Size ${sysEnv?.size ?? 2} · Res ${sysEnv?.resourceRating ?? 1} · Reaction: ${
                    environ.reactionStatus === "not_eligible" ? "not eligible" : environ.reactionStatus
                  }`}
                </div>
                {sysEnv?.tacticalHint && (
                  <div class="sp-tooltip-hint" style="font-size:11.5px;">
                    <strong>Hint:</strong> {sysEnv.tacticalHint}
                  </div>
                )}

                {/* Military Units */}
                {environ.military.length > 0 && (
                  <div class="sp-lane-box">
                    <span class="sp-lane-title">Military Forces</span>
                    {environ.military.map((entry, idx) => {
                      if (entry.kind === "concealed_stack") {
                        return (
                          <Tooltip
                            key={`con_${idx}`}
                            content={buildForceChipTooltip({
                              kind: "concealed_stack",
                              count: entry.count,
                              roleLabel: entry.role === "insurgent" ? "INS" : "HEG",
                            })}
                            enabled={tooltipsEnabled}
                          >
                            <div class="sp-force-row" tabIndex={0}>
                              {concealedIcon !== undefined && (
                                <img src={concealedIcon} alt="" aria-hidden="true" width="18" height="18" />
                              )}
                              <span>{`${entry.role === "insurgent" ? "INS" : "HEG"} Concealed ×${entry.count}`}</span>
                              <span class="sp-muted">Unrevealed</span>
                            </div>
                          </Tooltip>
                        );
                      }
                      const tpl = unitById.get(entry.templateId);
                      const unitIcon = tpl?.assetRefs?.counterIcon ? assetMap[tpl.assetRefs.counterIcon] : undefined;
                      return (
                        <Tooltip
                          key={entry.unitId}
                          content={tpl ? buildUnitTooltip(tpl) : null}
                          enabled={tooltipsEnabled}
                        >
                          <div class="sp-force-row" tabIndex={0}>
                            {unitIcon !== undefined && (
                              <img src={unitIcon} alt="" aria-hidden="true" width="18" height="18" />
                            )}
                            <span>{tpl?.name ?? entry.templateId}</span>
                            <span class="sp-pill">{`${entry.environCombat} SP`}</span>
                          </div>
                        </Tooltip>
                      );
                    })}
                  </div>
                )}

                <div class="sp-lane-grid">
                  <div class="sp-lane-box">
                    <span class="sp-lane-title">With Military</span>
                    {lanes.withMilitary.length === 0 ? (
                      <span class="sp-muted">None</span>
                    ) : (
                      lanes.withMilitary.map((op) => {
                        const charDef = charById.get(op.id);
                        const portrait = charDef?.assetRefs?.portrait ? assetMap[charDef.assetRefs.portrait] : undefined;
                        return (
                          <Tooltip
                            key={op.id}
                            content={buildOperativeTooltip(op, charDef, catalog)}
                            enabled={tooltipsEnabled}
                          >
                            <div class="sp-op-mini-row" tabIndex={0}>
                              <span style="display:flex;align-items:center;gap:6px;">
                                {portrait !== undefined && <img src={portrait} alt="" aria-hidden="true" width="24" height="24" class="sp-portrait-mini" />}
                                <span>{charDef?.name ?? op.id}</span>
                              </span>
                              <span class="sp-muted">{op.wounds > 0 ? `${op.wounds}W` : "0W"}</span>
                            </div>
                          </Tooltip>
                        );
                      })
                    )}
                  </div>

                  <div class="sp-lane-box">
                    <span class="sp-lane-title">Mission-Ready</span>
                    {lanes.missionReady.length === 0 ? (
                      <span class="sp-muted">None</span>
                    ) : (
                      lanes.missionReady.map((op) => {
                        const charDef = charById.get(op.id);
                        const portrait = charDef?.assetRefs?.portrait ? assetMap[charDef.assetRefs.portrait] : undefined;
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
                          <Tooltip
                            key={op.id}
                            content={buildOperativeTooltip(op, charDef, catalog)}
                            enabled={tooltipsEnabled}
                          >
                            <div class="sp-op-mini-row" tabIndex={0}>
                              <span style="display:flex;align-items:center;gap:6px;">
                                {portrait !== undefined && <img src={portrait} alt="" aria-hidden="true" width="24" height="24" class="sp-portrait-mini" />}
                                <span>{charDef?.name ?? op.id}</span>
                                {op.detected && detectedIcon !== undefined && (
                                  <img src={detectedIcon} alt="Detected" width="14" height="14" />
                                )}
                              </span>
                              <span class="sp-pill">{heal.label}</span>
                            </div>
                          </Tooltip>
                        );
                      })
                    )}
                  </div>

                  {lanes.prisoners.length > 0 && (
                    <div class="sp-lane-box">
                      <span class="sp-lane-title">Prisoners</span>
                      {lanes.prisoners.map((op) => {
                        const charDef = charById.get(op.id);
                        return (
                          <div key={op.id} class="sp-op-mini-row">
                            <span>{charDef?.name ?? op.id}</span>
                            <span class="sp-muted">{op.wounds > 0 ? `${op.wounds}W` : "0W"}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Local Encounter Profiles */}
                {(creatureDef !== undefined || speciesDef !== undefined) && (
                  <div class="sp-lane-box">
                    <span class="sp-lane-title">Encounter Profiles</span>
                    {creatureDef !== undefined && (
                      <Tooltip content={buildCreatureTooltip(creatureDef)} enabled={tooltipsEnabled}>
                        <div class="sp-force-row" tabIndex={0}>
                          {assetMap[`assets/icons/${creatureDef.id}.svg`] && (
                            <img src={assetMap[`assets/icons/${creatureDef.id}.svg`]} alt="" aria-hidden="true" width="18" height="18" />
                          )}
                          <span>{creatureDef.name}</span>
                          <span class="sp-chip sp-chip-alert">{`${creatureDef.combat}/${creatureDef.endurance}`}</span>
                        </div>
                      </Tooltip>
                    )}
                    {speciesDef !== undefined && (
                      <Tooltip content={buildSpeciesTooltip(speciesDef)} enabled={tooltipsEnabled}>
                        <div class="sp-force-row" tabIndex={0}>
                          {assetMap[`assets/icons/${speciesDef.id}.svg`] && (
                            <img src={assetMap[`assets/icons/${speciesDef.id}.svg`]} alt="" aria-hidden="true" width="18" height="18" />
                          )}
                          <span>{speciesDef.name}</span>
                          <span class="sp-pill">{`${speciesDef.combat}/${speciesDef.endurance}`}</span>
                        </div>
                      </Tooltip>
                    )}
                  </div>
                )}

                {exposureWarnings.length > 0 && (
                  <div class="sp-alert-banner" role="note">
                    <span class="sp-alert-icon" aria-hidden="true">!</span>
                    <div>
                      <strong>Exposure &amp; Contagion:</strong> {exposureWarnings[0]}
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
            <div class="sp-chip-row">
              {(["all", "friendly", "enemy", "detected", "wounded"] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  class={`sp-btn-xs${rosterFilter === f ? " sp-btn-active" : ""}`}
                  onClick={() => setRosterFilter(f)}
                >
                  {f[0]!.toUpperCase() + f.slice(1)}
                </button>
              ))}
            </div>

            {filteredOperatives.length === 0 && (
              <div class="sp-muted" style="font-size:12px;">No operatives match the active filter.</div>
            )}

            {filteredOperatives.map(({ op, planetName, environName }) => {
              const charDef = charById.get(op.id);
              const portrait = charDef?.assetRefs?.portrait ? assetMap[charDef.assetRefs.portrait] : undefined;
              const trpDef =
                op.transportId !== null && op.role === observed.viewerRole
                  ? trpById.get(op.transportId)
                  : undefined;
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
                <Tooltip
                  key={op.id}
                  content={buildOperativeTooltip(op, charDef, catalog)}
                  enabled={tooltipsEnabled}
                >
                  <div class="sp-roster-card" tabIndex={0}>
                    <div style="display:flex;gap:10px;align-items:center;">
                      {portrait !== undefined && (
                        <img
                          src={portrait}
                          alt={charDef?.name ?? op.id}
                          width="46"
                          height="46"
                          class="sp-portrait-roster"
                        />
                      )}
                      <div style="flex:1 1 auto;min-width:0;">
                        <div style="display:flex;justify-content:space-between;gap:6px;align-items:center;">
                          <strong>{charDef?.name ?? op.id}</strong>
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
                        <div class="sp-muted" style="font-size:11px;">
                          {`${planetName} · ${environName}`}
                        </div>
                      </div>
                    </div>

                    {charDef !== undefined && (
                      <div class="sp-stat-mini-grid">
                        <span>CMB {charDef.combat}</span>
                        <span>END {charDef.endurance}</span>
                        <span>INT {charDef.intelligence}</span>
                        <span>LDR {charDef.leadership}</span>
                        <span>DIP {charDef.diplomacy}</span>
                        <span>NAV {charDef.navigation}</span>
                      </div>
                    )}

                    <div class="sp-chip-row">
                      <span class="sp-pill">{formatOperativeLaneLabel(op.lane)}</span>
                      <span class="sp-pill">{heal.label}</span>
                      <span class="sp-pill">{op.detected ? "Detected" : "Undetected"}</span>
                      {op.wounds > 0 && <span class="sp-chip sp-chip-alert">{`${op.wounds}W`}</span>}
                    </div>

                    {trpDef !== undefined && (
                      <Tooltip content={buildTransportTooltip(trpDef)} enabled={tooltipsEnabled}>
                        <div class="sp-muted" style="font-size:11px;">
                          {`Ship: ${trpDef.name} (M${trpDef.maneuver} / P${trpDef.passengers})${op.transportDamaged === true ? " (Damaged)" : ""}`}
                        </div>
                      </Tooltip>
                    )}

                    {op.ownedPossessionIds !== null && op.ownedPossessionIds.length > 0 && (
                      <div style="margin-top:2px;display:flex;flex-wrap:wrap;gap:4px;align-items:center;">
                        <span class="sp-private-badge">Only you can see this</span>
                        {op.ownedPossessionIds.map((itemId) => {
                          const posDef = posById.get(itemId);
                          const posIcon = posDef?.assetRefs?.icon ? assetMap[posDef.assetRefs.icon] : undefined;
                          return (
                            <Tooltip
                              key={itemId}
                              content={posDef ? buildPossessionTooltip(posDef) : null}
                              enabled={tooltipsEnabled}
                            >
                              <span class="sp-pill">
                                {posIcon !== undefined && (
                                  <img src={posIcon} alt="" aria-hidden="true" width="12" height="12" />
                                )}
                                {posDef?.name ?? itemId}
                              </span>
                            </Tooltip>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </Tooltip>
              );
            })}
          </section>
        )}

        {activeTab === "log" && (
          <section class="sp-section" aria-label="Causal Event Log">
            <h3>Causal Event Log</h3>
            <div class="sp-chip-row">
              {(["all", "combat", "missions", "politics", "movement"] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  class={`sp-btn-xs${logFilter === f ? " sp-btn-active" : ""}`}
                  onClick={() => setLogFilter(f)}
                >
                  {f[0]!.toUpperCase() + f.slice(1)}
                </button>
              ))}
            </div>
            <ol class="sp-log-list" data-testid="causal-event-log">
              {seededEvents
                .filter((ev) => matchesLogFilter(ev.kind))
                .map((ev) => {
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
              {playbackLog
                .filter((entry) => matchesLogFilter(entry.kind))
                .map((entry) => {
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
