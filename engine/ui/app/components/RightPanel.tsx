import type { ComponentChildren } from "preact";
import { useRef, useState } from "preact/hooks";
import type { EventLogEntry, ObservedState, PublicCatalog } from "../../../core/client.js";
import { explainPlanetControl, type RulesQuerySet } from "../../../rules/queries/index.js";
import { formatOperativeLaneLabel } from "../../view-model/list-view.js";
import {
  formatLoyaltyLevel,
  formatHealingReadinessBadge,
  formatPlanetControlLifecycle,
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
import { useModalFocusTrap } from "./useModalFocusTrap.js";
import { Tooltip } from "./Tooltip.js";

export type RightPanelTab = "deploy" | "inspect" | "roster" | "log";

export interface RightPanelProps {
  readonly onCloseMobile: () => void;
  readonly returnFocusEl: HTMLElement | SVGElement | null;
  readonly fallbackFocusEl: HTMLElement | null;
  readonly showDeployTab?: boolean;
  readonly deploymentTabContent?: ComponentChildren;
  readonly openMobile: boolean;
  readonly activeTab: RightPanelTab;
  readonly onLocate: (planetId: string, environId: string) => void;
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
}



export function RightPanel({
  showDeployTab = false,
  deploymentTabContent = null,
  onCloseMobile,
  returnFocusEl,
  fallbackFocusEl,
  openMobile,
  activeTab,
  onSelectTab,
  onLocate,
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
}: RightPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const rosterTooltip = {
    enabled: tooltipsEnabled,
    focusable: true,
    group: useRef<(() => void) | null>(null),
  };
  useModalFocusTrap(openMobile, panelRef, onCloseMobile, returnFocusEl, fallbackFocusEl);
  const tabs: readonly RightPanelTab[] = showDeployTab
    ? ["deploy", "inspect", "roster", "log"]
    : ["inspect", "roster", "log"];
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
  const planetDefs = new Map(catalog.systems.flatMap((system) => system.planets.map((p) => [p.id, p] as const)));
  const sysPlanet = planet && planetDefs.get(planet.id);
  const sysEnv = sysPlanet?.environs.find((e) => e.id === environ?.id);
  const backdropUrl = sysPlanet?.assetRefs?.backdrop ? assetMap[sysPlanet.assetRefs.backdrop] : undefined;

  const preview = planet && (queries?.explainPlanetControl ?? explainPlanetControl)(observed, catalog, planet.id);
  const lifecycle = preview?.kind === "exact"
    ? formatPlanetControlLifecycle(preview.value)
    : null;

  const creatureDef =
    sysEnv?.creatureId !== null && sysEnv?.creatureId !== undefined
      ? catalog.creatures.find((c) => c.id === sysEnv.creatureId)
      : undefined;
  const speciesDef =
    sysEnv?.localPopulaceProfileId !== undefined
      ? catalog.speciesProfiles.find((s) => s.id === sysEnv.localPopulaceProfileId)
      : undefined;

  const allOperatives = activeTab !== "roster" ? [] : planets.flatMap((p) =>
    p.environs.flatMap((e) =>
      e.operatives.map((op) => ({
        op,
        planetId: p.id,
        environId: e.id,
        planetName: planetDefs.get(p.id)?.name ?? p.id,
        environName:
          planetDefs.get(p.id)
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
  const visibleEvents = activeTab === "log" ? seededEvents.filter((ev) => matchesLogFilter(ev.kind)) : [];
  const visibleBeats = activeTab === "log" ? playbackLog.filter((entry) => matchesLogFilter(entry.kind)) : [];

  return (
    <div
      ref={panelRef}
      role={openMobile ? "dialog" : "complementary"}
      aria-modal={openMobile || undefined}
      class={`sp-right-panel${openMobile ? " sp-right-panel-open" : ""}${highlightTarget ? " sp-tutorial-spot" : ""}`}
      aria-label="Tactical Inspect, Roster, and Event Log"
    >
      <div class="sp-inspector-nav">
        {openMobile && (
          <button type="button" class="sp-inspector-close" aria-label="Close inspector" onClick={onCloseMobile}>
            ×
          </button>
        )}
        <div class="sp-tabs" role="tablist" aria-label="Right panel sections">
          {tabs.map((tab, index) => (
            <button
              key={tab}
              data-testid={`right-tab-${tab}`}
              id={`inspector-${tab}`}
              type="button"
              role="tab"
              class="sp-tab"
              aria-controls="inspector-content"
              aria-selected={activeTab === tab}
              tabIndex={activeTab === tab ? 0 : -1}
              onClick={() => onSelectTab(tab)}
              onKeyDown={(event) => {
                const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
                  : event.key === "ArrowRight" ? (index + 1) % tabs.length
                  : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length : null;
                if (next === null) return;
                event.preventDefault();
                onSelectTab(tabs[next]!);
                document.getElementById(`inspector-${tabs[next]}`)?.focus();
              }}
            >
              {tab[0]!.toUpperCase() + tab.slice(1)}
            </button>
          ))}
        </div>
      </div>

      <div
        key={activeTab === "inspect" ? `inspect-${planet?.id}-${environ?.id}` : activeTab}
        class="sp-panel-body"
        role="tabpanel"
        id="inspector-content"
        aria-labelledby={`inspector-${activeTab}`}
        tabIndex={0}
      >
        {activeTab === "deploy" && showDeployTab && deploymentTabContent}
        {activeTab === "inspect" && !planet && <p class="sp-muted">No location selected.</p>}
        {activeTab === "inspect" && planet && (
          <>
            <header class="sp-inspector-place" data-terrain={sysEnv?.environType}>
              {sysEnv && <span class="sp-terrain" aria-hidden="true" />}
              {!sysEnv && backdropUrl && <img src={backdropUrl} alt="" class="sp-planet-backdrop" />}
              {environ && <div class="sp-inspector-kicker">{sysPlanet?.name ?? planet.id}</div>}
              <h2 aria-live="polite">{sysEnv?.name ?? environ?.id ?? sysPlanet?.name ?? planet.id}</h2>
              {sysEnv && (
                <div class="sp-inspector-meta">
                  {`${sysEnv.environType} · Size ${sysEnv.size} · Resources ${sysEnv.resourceRating}`}
                </div>
              )}
            </header>

            {environ && (
              <section class="sp-section" aria-label="Local forces">
                <h3>Forces</h3>
                {environ.military.length === 0 && <span class="sp-muted">No military units here.</span>}
                {environ.military.length > 0 && (
                  <div class="sp-lane-box">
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
                              <span class="sp-muted">Unknown SP</span>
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
                            <span>{entry.role === "insurgent" ? "INS" : "HEG"} · {tpl?.name ?? entry.templateId}</span>
                            <span class="sp-pill">{`${entry.environCombat} SP`}</span>
                          </div>
                        </Tooltip>
                      );
                    })}
                  </div>
                )}

                {environ.operatives.map((op) => {
                  const character = charById.get(op.id);
                  const portrait = character?.assetRefs?.portrait && assetMap[character.assetRefs.portrait];
                  return (
                    <Tooltip key={op.id} content={buildOperativeTooltip(op, character, catalog)} enabled={tooltipsEnabled}>
                      <div class="sp-op-mini-row" tabIndex={0}>
                        {portrait && <img src={portrait} alt="" class="sp-portrait-mini" />}
                        <div>
                          <strong>{character?.name ?? op.id}</strong>
                          <div class="sp-muted">
                            {op.role === "insurgent" ? "INS" : "HEG"} · {op.lane === "mission_stack" ? "Mission stack" : formatOperativeLaneLabel(op.lane)}
                            {op.detected && " · Detected"}
                            {op.wounds > 0 && ` · ${op.wounds}W`}
                          </div>
                        </div>
                      </div>
                    </Tooltip>
                  );
                })}
                {environ.operatives.some((op) =>
                  op.role === observed.viewerRole && op.lane === "mission_stack" && op.detected
                ) && (
                  <div class="sp-alert-banner" role="note">
                    Joining this detected mission stack exposes your operatives.
                  </div>
                )}
                {environ.hasInsurgentCamp && <strong>Insurgent camp</strong>}
                <div class="sp-muted">Reaction {environ.reactionStatus.replace("_", " ")}</div>
              </section>
            )}

            <section class="sp-section" aria-label="Planet Control Lifecycle">
              <h3>Planet control</h3>
              <dl class="sp-inspector-facts">
                <dt>Status</dt><dd>{lifecycle?.steps.find((step) => step.active)?.label ?? planet.controlState.replaceAll("_", " ")}</dd>
                <dt>Controller</dt><dd>{planet.actualController}</dd>
                <dt>Loyalty</dt><dd>{formatLoyaltyLevel(planet.loyalty)}{lifecycle?.loyaltyLocked && planet.loyalty !== null && " (locked)"}</dd>
                <dt>Defense base</dt><dd>Level {planet.pdbLevel} · {planet.pdbStatus.toUpperCase()}</dd>
              </dl>
              {lifecycle && (
                <>
                  <div data-testid="rebellion-yield-readout">
                    Rebellion yield · {lifecycle.rebellionYieldLabel}
                    {planet.popularSurgeEnvironId != null && (
                      <div class="sp-muted">
                        1× Popular Surge active · {sysPlanet?.environs.find((e) => e.id === planet.popularSurgeEnvironId)?.name ?? planet.popularSurgeEnvironId}
                      </div>
                    )}
                  </div>
                  <details class="sp-inspector-rules">
                    <summary>Control and repair</summary>
                    <p>Base repair · {lifecycle.nextBaseRepairParityLabel}</p>
                    <ul>
                      {lifecycle.nextTransitionChecklist.map((req) => <li key={req}>{req}</li>)}
                    </ul>
                  </details>
                </>
              )}
            </section>

            {(creatureDef || speciesDef || sysEnv?.tacticalHint || sysPlanet?.description || sysEnv?.description) && (
              <section class="sp-section" aria-label="Location details">
                <h3>Field notes</h3>
                {sysEnv?.tacticalHint && <p class="sp-inspector-hint">{sysEnv.tacticalHint}</p>}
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
                {sysEnv?.description && <p class="sp-muted">{sysEnv.description}</p>}
                {sysPlanet?.description && <p class="sp-muted">{sysPlanet.description}</p>}
              </section>
            )}
          </>
        )}

        {activeTab === "roster" && (
          <section class="sp-section" aria-label="Operative Roster">
            <h2>Operatives <small>{filteredOperatives.length}</small></h2>
            <div class="sp-chip-row sp-inspector-filters">
              {(["all", "friendly", "enemy", "detected", "wounded"] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  class={`sp-btn-xs${rosterFilter === f ? " sp-btn-active" : ""}`}
                  aria-pressed={rosterFilter === f}
                  onClick={() => setRosterFilter(f)}
                >
                  {f[0]!.toUpperCase() + f.slice(1)}
                </button>
              ))}
            </div>

            {filteredOperatives.length === 0 && (
              <div class="sp-muted" style="font-size:12px;">No operatives match the active filter.</div>
            )}

            {filteredOperatives.map(({ op, planetId, environId, planetName, environName }) => {
              const charDef = charById.get(op.id);
              const portrait = charDef?.assetRefs?.portrait ? assetMap[charDef.assetRefs.portrait] : undefined;
              const trpDef =
                op.transportId !== null && op.role === observed.viewerRole
                  ? trpById.get(op.transportId)
                  : undefined;
              const healing = op.wounds > 0 ? queries?.explainHealing(observed, catalog, op.id) : null;
              const heal = healing?.kind === "exact" &&
                (healing.value.eligibleForNaturalHealing || healing.value.eligibleForActiveHealing)
                ? formatHealingReadinessBadge(healing.value)
                : null;
              return (
                <div key={op.id} class="sp-roster-card">
                  <Tooltip
                    {...rosterTooltip}
                    className="sp-roster-summary"
                    content={buildOperativeTooltip(op, charDef, catalog)}
                  >
                    <div style="display:flex;gap:10px;align-items:center;">
                      {portrait !== undefined && (
                        <img
                          src={portrait}
                          alt=""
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
                        <div class="sp-muted">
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
                      <span class="sp-pill">{op.lane === "mission_stack" ? "Mission stack" : formatOperativeLaneLabel(op.lane)}</span>
                      {op.actedThisTurn && <span class="sp-pill">Acted</span>}
                      {heal && <span class="sp-pill">{heal.label}</span>}
                      <span class="sp-pill">{op.detected ? "Detected" : "Undetected"}</span>
                      {op.wounds > 0 && <span class="sp-chip sp-chip-alert">{`${op.wounds}W`}</span>}
                    </div>
                  </Tooltip>

                  {trpDef !== undefined && (
                    <Tooltip {...rosterTooltip} content={buildTransportTooltip(trpDef)}>
                      <div class="sp-muted">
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
                            {...rosterTooltip}
                            content={posDef ? buildPossessionTooltip(posDef) : null}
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
                  <button type="button" class="sp-roster-locate"
                    aria-label={`Locate ${charDef?.name ?? op.id} at ${environName}`}
                    onClick={() => onLocate(planetId, environId)}>
                    Inspect {environName} →
                  </button>
                </div>
              );
            })}
          </section>
        )}

        {activeTab === "log" && (
          <section class="sp-section" aria-label="Causal Event Log">
            <h2>Event log <small>{visibleEvents.length + visibleBeats.length}</small></h2>
            <div class="sp-chip-row sp-inspector-filters">
              {(["all", "combat", "missions", "politics", "movement"] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  class={`sp-btn-xs${logFilter === f ? " sp-btn-active" : ""}`}
                  aria-pressed={logFilter === f}
                  onClick={() => setLogFilter(f)}
                >
                  {f[0]!.toUpperCase() + f.slice(1)}
                </button>
              ))}
            </div>
            <ol class="sp-log-list" data-testid="causal-event-log">
              {visibleEvents.map((ev) => {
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
              {visibleBeats.map((entry) => {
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
              {visibleEvents.length === 0 && visibleBeats.length === 0 && (
                <li class="sp-muted">{logFilter === "all" ? "No events recorded yet." : "No matching events."}</li>
              )}
            </ol>
          </section>
        )}
      </div>
    </div>
  );
}
