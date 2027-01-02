import { Portrait } from "./Artwork.js";
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { resolveCharacterDef } from "../../../core/character-resolve.js";
import type { EventLogEntry, ObservedState, PublicCatalog } from "../../../core/client.js";
import type { ObservedStateV2 } from "../../../core/observation.js";
import type { ObservedMilitaryEntry } from "../../../core/projection/types.js";
import { explainPlanetControl, type RulesQuerySet } from "../../../rules/queries/index.js";
import { resolveEffectiveMissionMinLetters } from "../../../rules/queries/tables.js";
import { provinceObservation, provinceStacks } from "../../view-model/deployment.js";
import { formatOperativeLaneLabel } from "../../view-model/list-view.js";
import { previewLiveDomino } from "../../view-model/live-decision.js";
import { forecastDestinationMissions } from "../../view-model/mission-dossier.js";
import { DestinationMissionForecastCard } from "./MovementBoard.js";
import {
  formatLoyaltyLevel,
  formatHealingReadinessBadge,
  formatPlanetControlLifecycle,
} from "../../view-model/odds-card.js";
import type { PlaybackLogEntry } from "../../view-model/playback.js";
import { FieldLog } from "./FieldLog.js";
import {
  buildCreatureTooltip,
  buildForceChipTooltip,
  buildOperativeTooltip,
  buildPossessionTooltip,
  buildSpeciesTooltip,
  buildTransportTooltip,
  buildUnitTooltip,
  formatControlConversionRule,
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
  readonly hqIntelSlot?: ComponentChildren;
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
  readonly unreadLogCount?: number;
}

function groupVisibleUnits(entries: readonly ObservedMilitaryEntry[]) {
  const groups = new Map<string, { entry: ObservedMilitaryEntry; count: number }>();
  for (const entry of entries) {
    const key = entry.kind === "concealed_stack" ? entry.role
      : `${entry.role}:${entry.templateId}:${entry.environCombat}`;
    const count = entry.kind === "concealed_stack" ? entry.count : 1;
    groups.set(key, { entry, count: (groups.get(key)?.count ?? 0) + count });
  }
  return [...groups.values()];
}

export function RightPanel({
  showDeployTab = false,
  deploymentTabContent = null,
  hqIntelSlot = null,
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
  unreadLogCount = 0,
}: RightPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const rosterTooltip = {
    enabled: tooltipsEnabled,
    focusable: true,
    group: useRef<(() => void) | null>(null),
  };
  useModalFocusTrap(openMobile, panelRef, onCloseMobile, returnFocusEl, fallbackFocusEl);
  useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [activeTab, selectedPlanetId, selectedEnvironId]);
  const tabs: readonly RightPanelTab[] = showDeployTab
    ? ["deploy", "inspect", "roster", "log"]
    : ["inspect", "roster", "log"];
  const [rosterFilter, setRosterFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [ranking, setRanking] = useState("friendly");
  useEffect(() => {
    setRosterFilter("all");
    setSearch("");
    setRanking("friendly");
  }, [observed.scenarioId, observed.viewerRole]);

  const ratings = [
    ["combat", "Combat"], ["endurance", "Endurance"], ["intelligence", "Intelligence"],
    ["leadership", "Leadership"], ["diplomacy", "Diplomacy"], ["navigation", "Navigation"],
  ] as const;
  const rank = ratings.find(([key]) => key === ranking)?.[0];

  const planets = observed.planets ?? [];
  const planet = planets.find((p) => p.id === selectedPlanetId) ?? planets[0];
  const environ =
    planet?.environs.find((e) => e.id === selectedEnvironId) ?? planet?.environs[0];

  const posById = new Map(catalog.possessions.map((p) => [p.id, p]));
  const unitById = new Map(catalog.units.map((u) => [u.id, u]));
  const trpById = new Map(catalog.transports.map((t) => [t.id, t]));
  const planetDefs = new Map(catalog.systems.flatMap((system) => system.planets.map((p) => [p.id, p] as const)));
  const sysPlanet = planet && planetDefs.get(planet.id);
  const sysEnv = sysPlanet?.environs.find((e) => e.id === environ?.id);
  const backdropUrl = sysPlanet?.assetRefs?.backdrop ? assetMap[sysPlanet.assetRefs.backdrop] : undefined;

  const isProvince = catalog.ruleset.tier === "province";
  const observedV2 = observed as ObservedState & Partial<ObservedStateV2>;
  const oncePerGameCreaturesUsed = observedV2.oncePerGameCreaturesUsed ?? [];
  const permanentElim = catalog.ruleset.variantFlags.permanentOperativeEliminationWithCappedSubs === true;
  const subCapDefault = observed.viewerRole === "insurgent" ? 5 : 3;
  const retiredSubs = observedV2.retiredSubstituteCountByRole?.[observed.viewerRole] ?? 0;

  const preview = planet && (queries?.explainPlanetControl ?? explainPlanetControl)(observed, catalog, planet.id);
  const lifecycle = preview?.kind === "exact"
    ? formatPlanetControlLifecycle(preview.value, planet?.popularSurgeEnvironId !== null, catalog.ruleset.tier)
    : null;
  const controlConversionDomino =
    isProvince && planet && planet.controlState === "rebellion"
      ? previewLiveDomino(observed, catalog, {
          sourcePlanetId: planet.id,
          family: "insurgent_control_acquired",
          direction: "toward_insurgent",
          shiftMagnitude: 2,
        })
      : null;
  const environMissionForecast =
    activeTab === "inspect" && environ
      ? forecastDestinationMissions(observed, catalog, environ.id, [], { allowLocationOnly: true })
      : null;

  const creatureDef =
    sysEnv?.creatureId !== null && sysEnv?.creatureId !== undefined
      ? catalog.creatures.find((c) => c.id === sysEnv.creatureId)
      : undefined;
  const speciesDef =
    sysEnv?.localPopulaceProfileId !== undefined
      ? catalog.speciesProfiles.find((s) => s.id === sysEnv.localPopulaceProfileId)
      : undefined;

  const spaceStacks = provinceStacks(observed);
  const allOperatives = activeTab !== "roster" ? [] : [
    ...planets.flatMap((p) =>
      p.environs.flatMap((e) =>
        e.operatives.map((op) => ({
          op,
          planetId: p.id,
          environId: e.id,
          planetName: planetDefs.get(p.id)?.name ?? "World",
          environName:
            planetDefs.get(p.id)
              ?.environs.find((se) => se.id === e.id)?.name ?? "Location",
          spaceKind: null as "orbit" | "drift" | null,
        })),
      ),
    ),
    ...spaceStacks.flatMap(({ kind, id, stack }) =>
      stack.operatives.map((op) => ({
        op,
        planetId: kind === "orbit" ? id : "",
        environId: "",
        planetName: kind === "orbit" ? (planetDefs.get(id)?.name ?? id) : "Deep Space",
        environName: kind === "orbit" ? "Orbit" : `Drift · ${id}`,
        spaceKind: kind,
      })),
    ),
  ];
  const activeSubstituteCount = allOperatives.filter(
    ({ op }) => op.role === observed.viewerRole && /^(?:vh_)?sub_/.test(op.id),
  ).length;
  const remainingSubstitutes = Math.max(0, subCapDefault - activeSubstituteCount - retiredSubs);
  const spaceMilitarySummary = activeTab !== "roster" ? [] : spaceStacks
    .filter(({ stack }) => stack.military.length > 0)
    .map(({ kind, id, stack }) => ({
      key: `${kind}:${id}`,
      label: kind === "orbit" ? `${planetDefs.get(id)?.name ?? id} Orbit` : `Drift · ${id}`,
      units: groupVisibleUnits(stack.military),
    }));

  const words = search.trim().toLowerCase().split(/\s+/);
  const filteredOperatives = allOperatives.filter(({ op, planetName, environName, environId }) => {
    const own = op.role === observed.viewerRole;
    const terms = [
      resolveCharacterDef(catalog, op)?.name, planetName, environName, op.role,
      own && op.transportId ? trpById.get(op.transportId)?.name : "",
      ...(own ? op.ownedPossessionIds ?? [] : []).map((id) => posById.get(id)?.name),
    ].join(" ").toLowerCase();
    if (!words.every((word) => terms.includes(word))) return false;
    if (rosterFilter === "here") return environId === selectedEnvironId;
    if (rosterFilter === "friendly") return op.role === observed.viewerRole;
    if (rosterFilter === "enemy") return op.role !== observed.viewerRole;
    if (rosterFilter === "detected") return op.detected;
    if (rosterFilter === "wounded") return op.wounds > 0;
    return true;
  });

  if (ranking === "friendly") {
    filteredOperatives.sort((a, b) =>
      Number(a.op.role !== observed.viewerRole) - Number(b.op.role !== observed.viewerRole));
  } else if (rank) {
    filteredOperatives.sort((a, b) =>
      (resolveCharacterDef(catalog, b.op)?.[rank] ?? -1) - (resolveCharacterDef(catalog, a.op)?.[rank] ?? -1));
  }
  const planetOrbit = planet ? provinceObservation(observed).orbits?.[planet.id] : undefined;
  const concealedIcon = assetMap["assets/icons/status_concealed_stack.svg"];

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
              {tab === "log" && unreadLogCount > 0 && (
                <span class="sp-tab-badge" aria-label={`${unreadLogCount} new events`}>
                  {unreadLogCount > 9 ? "9+" : unreadLogCount}
                </span>
              )}
            </button>
          ))}
        </div>
      </div>

      <div
        ref={bodyRef}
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
              {environ && <div class="sp-inspector-kicker">{sysPlanet?.name ?? "World"}</div>}
              <h2 aria-live="polite">{sysEnv?.name ?? sysPlanet?.name ?? "Location"}</h2>
              {sysEnv && (
                <div class="sp-inspector-meta">
                  {`${sysEnv.environType} · Size ${sysEnv.size} · Resources ${sysEnv.resourceRating}`}
                  {sysEnv.coupRating != null && ` · Coup ${sysEnv.coupRating}`}
                </div>
              )}
            </header>

            {environ && (
              <section class="sp-section" aria-label="Local forces">
                <div class="sp-inspector-line">
                  <h3>Forces</h3>
                  <span class="sp-pill" data-reaction={environ.reactionStatus}>
                    Reaction {environ.reactionStatus.replace("_", " ")}
                  </span>
                </div>
                {environ.military.length === 0 && <span class="sp-muted">No military units here.</span>}
                {environ.military.length > 0 && (
                  <div class="sp-lane-box">
                    {groupVisibleUnits(environ.military).map(({ entry, count }, idx) => {
                      if (entry.kind === "concealed_stack") {
                        return (
                          <Tooltip
                            key={`con_${idx}`}
                            content={buildForceChipTooltip({
                              kind: "concealed_stack",
                              count,
                              roleLabel: entry.role === "insurgent" ? "INS" : "HEG",
                            })}
                            enabled={tooltipsEnabled}
                          >
                            <div class="sp-force-row" tabIndex={0}>
                              {concealedIcon !== undefined && (
                                <img src={concealedIcon} alt="" aria-hidden="true" width="18" height="18" />
                              )}
                              <span>{`${entry.role === "insurgent" ? "INS" : "HEG"} Concealed ×${count}`}</span>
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
                            <span>{entry.role === "insurgent" ? "INS" : "HEG"} · {tpl?.name ?? "Military unit"}{count > 1 && ` ×${count}`}</span>
                            <span class="sp-pill">{`${entry.environCombat * count} SP`}</span>
                          </div>
                        </Tooltip>
                      );
                    })}
                  </div>
                )}

                {environ.operatives.map((op) => {
                  const character = resolveCharacterDef(catalog, op);
                  const portrait = character?.assetRefs?.portrait && assetMap[character.assetRefs.portrait];
                  return (
                    <Tooltip key={op.id} content={buildOperativeTooltip(op, character, catalog)} enabled={tooltipsEnabled}>
                      <div class="sp-op-mini-row" tabIndex={0}>
                        {portrait && <Portrait src={portrait} size={36} class="sp-portrait-mini" />}
                        <div>
                          <strong>{character?.name ?? "Operative"}</strong>
                          <div class="sp-muted">
                            {op.role === "insurgent" ? "INS" : "HEG"} · {op.lane === "mission_stack" ? "Mission stack" : formatOperativeLaneLabel(op.lane)}
                            {op.detected && " · Detected"}
                            {op.wounds > 0 && ` · ${op.wounds}W`}
                            {op.disabledThisPhase ? " · Disabled" : op.actedThisTurn && " · Acted"}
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
                {environ.operatives.length > 0 && (
                  <button type="button" class="sp-inspect-link" onClick={() => {
                    setRosterFilter("here");
                    setSearch("");
                    setRanking("friendly");
                    onSelectTab("roster");
                    document.getElementById("inspector-roster")?.focus();
                  }}>View local roster →</button>
                )}
              </section>
            )}

            {!!environ?.missionGroups.length && (
              <section class="sp-section" aria-label="Local missions">
                <h3>Missions</h3>
                {environ.missionGroups.map((group) => {
                  const mission = catalog.missions.find((m) => m.code === group.missionCode && m.role === group.role);
                  const requiredLetters = mission
                    ? resolveEffectiveMissionMinLetters(mission, planet.loyalty)
                    : 1;
                  const members = environ.operatives.filter((op) => group.memberIds.includes(op.id))
                    .map((op) => resolveCharacterDef(catalog, op)?.name).filter(Boolean);
                  return (
                    <div key={group.id} class="sp-mission-line">
                      <div class="sp-inspector-line">
                        <strong>{mission?.name ?? "Mission"} · {group.missionCode}</strong>
                        <span data-side={group.role}>{group.role === "insurgent" ? "INS" : "HEG"}</span>
                      </div>
                      <span>{group.aborted ? "Aborted" : mission
                        ? `Letters ${group.accumulatedLetters} · Minimum ${requiredLetters}`
                        : `${group.accumulatedLetters} letters`}</span>
                      <p class="sp-muted">{group.isCamp ? "Camp" : members.join(", ")}</p>
                    </div>
                  );
                })}
              </section>
            )}

            {planetOrbit && (planetOrbit.military.length > 0 || planetOrbit.operatives.length > 0) && (
              <section class="sp-section" aria-label="Orbital forces">
                <h3>Orbit</h3>
                {planetOrbit.military.length > 0 && (
                  <div class="sp-lane-box">
                    {groupVisibleUnits(planetOrbit.military).map(({ entry, count }, idx) => (
                      <div key={`orb_mil_${idx}`} class="sp-force-row">
                        <span>
                          {entry.kind === "concealed_stack"
                            ? `${entry.role === "insurgent" ? "INS" : "HEG"} Concealed ×${count}`
                            : `${entry.role === "insurgent" ? "INS" : "HEG"} · ${unitById.get(entry.templateId)?.name ?? "Unit"}${count > 1 ? ` ×${count}` : ""}`}
                        </span>
                        <span class="sp-pill">
                          {entry.kind === "concealed_stack" ? "Unknown" : `${entry.environCombat * count} SP`}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                {planetOrbit.operatives.map((op) => {
                  const def = resolveCharacterDef(catalog, op);
                  return (
                    <div key={op.id} class="sp-op-mini-row">
                      <div>
                        <strong>{def?.name ?? "Operative"}</strong>
                        <div class="sp-muted">
                          {op.role === "insurgent" ? "INS" : "HEG"} · Orbit · {formatOperativeLaneLabel(op.lane)}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </section>
            )}

            {hqIntelSlot !== null && (
              <section class="sp-section" aria-label="HQ Intelligence" data-testid="hq-intel-slot">
                {hqIntelSlot}
              </section>
            )}

            {environMissionForecast !== null && (
              <DestinationMissionForecastCard forecast={environMissionForecast} />
            )}

            <section class="sp-section" aria-label="Planet Control Lifecycle">
              <h3>Planet control</h3>
              <dl class="sp-inspector-facts">
                <dt>Status</dt><dd>{lifecycle?.steps.find((step) => step.active)?.label ?? planet.controlState.replaceAll("_", " ")}</dd>
                <dt>Controller</dt><dd>{planet.actualController}</dd>
                <dt>Loyalty</dt><dd>{formatLoyaltyLevel(planet.loyalty)}{lifecycle?.loyaltyLocked && planet.loyalty !== null && " (locked)"}</dd>
                <dt>Defense base</dt><dd>Level {planet.pdbLevel} · {planet.pdbStatus.toUpperCase()}</dd>
              </dl>
              <p class="sp-muted" data-testid="control-conversion-rule">{formatControlConversionRule(catalog.ruleset)}</p>
              {lifecycle ? (
                <>
                  <div data-testid="rebellion-yield-readout">
                    Rebellion yield · {lifecycle.rebellionYieldLabel}
                    {planet.popularSurgeEnvironId != null && (
                      <div class="sp-muted">
                        1× Popular Surge active · {sysPlanet?.environs.find((e) => e.id === planet.popularSurgeEnvironId)?.name ?? "Location"}
                      </div>
                    )}
                  </div>
                  <details class="sp-inspector-rules">
                    <summary>{isProvince ? "Control and defense upgrades" : "Control and repair"}</summary>
                    <p>{isProvince ? lifecycle.nextBaseRepairParityLabel : `Base repair · ${lifecycle.nextBaseRepairParityLabel}`}</p>
                    <ul>
                      {lifecycle.nextTransitionChecklist.map((req) => <li key={req}>{req}</li>)}
                    </ul>
                  </details>
                </>
              ) : (
                <p class="sp-muted" data-testid="planet-control-unknown">Unknown</p>
              )}
              {controlConversionDomino?.kind === "exact" && controlConversionDomino.value.triggered && (
                <div class="sp-inspector-domino" data-testid="domino-control-preview">
                  <strong>Control conversion Domino preview</strong>
                  <ul>
                    {controlConversionDomino.value.affectedPlanets.map((ap) => (
                      <li key={ap.planetId}>
                        {`${planetDefs.get(ap.planetId)?.name ?? ap.planetId}: ${ap.beforeLoyalty} → ${ap.afterLoyalty}`}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>

            {(creatureDef || speciesDef || oncePerGameCreaturesUsed.length > 0 || sysEnv?.tacticalHint || sysPlanet?.description || sysEnv?.description) && (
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
                          <span>
                            {creatureDef.name}
                            {oncePerGameCreaturesUsed.includes(creatureDef.id) ? " (Used)" : ""}
                          </span>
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
                {oncePerGameCreaturesUsed.length > 0 && (
                  <div class="sp-muted" data-testid="once-per-game-creatures-used">
                    Once-per-game creatures used:{" "}
                    {oncePerGameCreaturesUsed
                      .map((cid) => catalog.creatures.find((c) => c.id === cid)?.name ?? cid)
                      .join(", ")}
                  </div>
                )}
                {sysEnv?.description && <p class="sp-muted">{sysEnv.description}</p>}
                {sysPlanet?.description && <p class="sp-muted">{sysPlanet.description}</p>}
              </section>
            )}
          </>
        )}

        {activeTab === "roster" && (
          <section class="sp-section sp-roster" aria-label="Operative Roster">
            <header class="sp-record-tools">
              <div class="sp-inspector-line">
                <h2>Roster <small aria-live="polite">{filteredOperatives.length}/{allOperatives.length}</small></h2>
                <select value={ranking} aria-label="Sort operatives by base rating"
                  onChange={(event) => setRanking(event.currentTarget.value)}>
                  <option value="friendly">Friendly first</option>
                  <option value="location">By location</option>
                  {ratings.map(([stat, label]) => <option key={stat} value={stat}>{label} ↓</option>)}
                </select>
              </div>
              {permanentElim && (
                <div class="sp-chip-row" data-testid="permanent-elimination-status">
                  <span class="sp-chip sp-chip-alert">Permanent Elimination</span>
                  <span class="sp-pill">{`Substitutes remaining: ${remainingSubstitutes}/${subCapDefault}`}</span>
                </div>
              )}
              <input type="search" aria-label="Search roster" placeholder="Find a name, place, ship or item"
                value={search} onInput={(event) => setSearch(event.currentTarget.value)} />
              <div class="sp-chip-row sp-inspector-filters">
                {(["all", "here", "friendly", "enemy", "detected", "wounded"] as const).map((f) => (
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
              {rosterFilter === "here" && <span class="sp-muted">At {sysEnv?.name ?? "the selected location"}</span>}
              {(search || rosterFilter !== "all" || ranking !== "friendly") && (
                <button type="button" class="sp-record-reset" onClick={() => {
                  setSearch("");
                  setRosterFilter("all");
                  setRanking("friendly");
                }}>Clear filters</button>
              )}
            </header>
            {filteredOperatives.length === 0 && (
              <p class="sp-record-empty">{allOperatives.length
                ? "No operatives match these filters." : "No operatives are visible on the map."}</p>
            )}

            {filteredOperatives.map(({ op, planetId, environId, planetName, environName }) => {
              const charDef = resolveCharacterDef(catalog, op);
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
                        <Portrait src={portrait} size={52} class="sp-portrait-roster" />
                      )}
                      <div style="flex:1 1 auto;min-width:0;">
                        <div style="display:flex;justify-content:space-between;gap:6px;align-items:center;">
                          <strong>{charDef?.name ?? "Operative"}</strong>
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
                        {ratings.map(([stat, label]) => (
                          <span key={stat} title={`Base ${label.toLowerCase()}`} data-ranked={stat === rank}>
                            {stat === "leadership" ? "LDR" : stat === "combat" ? "CMB" : label.slice(0, 3).toUpperCase()} {charDef[stat]}
                          </span>
                        ))}
                      </div>
                    )}

                    <div class="sp-chip-row">
                      <span class="sp-pill">{op.lane === "mission_stack" ? "Mission stack" : formatOperativeLaneLabel(op.lane)}</span>
                      {op.actedThisTurn && <span class="sp-pill">Acted</span>}
                      {op.disabledThisPhase && <span class="sp-pill">Disabled</span>}
                      {heal && <span class="sp-pill">{heal.label}</span>}
                      <span class="sp-pill" data-exposed={op.detected}>{op.detected ? "Detected" : "Undetected"}</span>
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

                  {op.role === observed.viewerRole && op.ownedPossessionIds !== null && op.ownedPossessionIds.length > 0 && (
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
                              {posDef?.name ?? "Item"}
                            </span>
                          </Tooltip>
                        );
                      })}
                    </div>
                  )}
                  {environId && (
                    <button type="button" class="sp-roster-locate"
                      aria-label={`Locate ${charDef?.name ?? "operative"} at ${environName}`}
                      onClick={() => onLocate(planetId, environId)}>
                      Inspect {environName} →
                    </button>
                  )}
                </div>
              );
            })}
            {spaceMilitarySummary.length > 0 && (
              <div class="sp-lane-box" data-testid="roster-space-units">
                <span class="sp-lane-title">Orbital &amp; Drift Units</span>
                {spaceMilitarySummary.map(({ key, label, units }) => (
                  <div key={key} class="sp-force-row">
                    <strong>{label}</strong>
                    <span>
                      {units.map(({ entry, count }) =>
                        entry.kind === "concealed_stack"
                          ? `${entry.role === "insurgent" ? "INS" : "HEG"} ?×${count}`
                          : `${unitById.get(entry.templateId)?.name ?? "Unit"}${count > 1 ? ` ×${count}` : ""}`,
                      ).join(", ")}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {activeTab === "log" && (
          <FieldLog
            catalog={catalog}
            observed={observed}
            seededEvents={seededEvents}
            playbackLog={playbackLog}
            onLocate={onLocate}
          />
        )}
      </div>
    </div>
  );
}
