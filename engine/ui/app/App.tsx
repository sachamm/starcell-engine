import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type {
  DecisionKind,
  EventLogEntry,
  GameAction,
  PublicCatalog,
  Role,
  ViewVersion,
} from "../../core/client.js";
import { ALL_DECISION_KINDS } from "../../core/decisions.js";
import {
  getDecisionCopy,
  getDecisionPresentation,
} from "../view-model/decision-presentation.js";
import {
  decodeOpaqueSaveEnvelope,
  encodeOpaqueSaveEnvelope,
  findLegalPassAction,
} from "../view-model/live-decision.js";
import {
  advancePlaybackBeat,
  createPlaybackState,
  enqueueViewUpdate,
  PLAYBACK_DELAY_MS,
  PLAYBACK_SPEEDS,
  setPlaybackSpeed,
  skipAllPlaybackBeats,
  type PlaybackSpeed,
  type PlaybackState,
} from "../view-model/playback.js";
import { BUNDLED_SCENARIO_OPTIONS } from "./campaign-bundle.js";
import type {
  DemoPresetId,
  SeatClientFactory,
  SeatSession,
  SessionMode,
} from "./client-factory.js";
import { DecisionDrawer } from "./components/DecisionDrawer.js";
import { HelpDialog, type ShortcutMap } from "./components/HelpDialog.js";
import { ListViewTable } from "./components/ListViewTable.js";
import { RightPanel, type RightPanelTab } from "./components/RightPanel.js";
import { StarSystemMap } from "./components/StarSystemMap.js";

export interface AppProps {
  readonly clientFactory: SeatClientFactory;
}

const VALID_PRESETS: readonly DemoPresetId[] = [
  "u1_orbital",
  "u2_movement_privacy",
  "u3_search_combat_items",
  "u4_rebellion_missions",
  "u5_full_loop",
];

const DEFAULT_SOLO_SEED = "starcell-solo-seed-1";

function parseInitialParams(): {
  readonly mode: SessionMode;
  readonly presetId: DemoPresetId;
  readonly role: Role;
  readonly scenarioId: string;
  readonly seed: string;
  readonly fixtureKind: DecisionKind | undefined;
} {
  if (typeof window === "undefined") {
    return {
      mode: "live",
      presetId: "u1_orbital",
      role: "insurgent",
      scenarioId: "scn_spark",
      seed: DEFAULT_SOLO_SEED,
      fixtureKind: undefined,
    };
  }
  const params = new URLSearchParams(window.location.search);
  const rawMode = params.get("mode");
  const rawPreset = params.get("preset") as DemoPresetId | null;
  const presetId: DemoPresetId =
    rawPreset !== null && VALID_PRESETS.includes(rawPreset) ? rawPreset : "u1_orbital";
  const rawRole = params.get("role");
  const role: Role = rawRole === "hegemony" ? "hegemony" : "insurgent";
  const scenarioId = params.get("scenario") ?? "scn_spark";
  const seed = params.get("seed") ?? DEFAULT_SOLO_SEED;
  const rawFixture = params.get("fixture") as DecisionKind | null;
  const fixtureKind =
    rawFixture !== null && (ALL_DECISION_KINDS as readonly string[]).includes(rawFixture)
      ? rawFixture
      : undefined;

  const mode: SessionMode =
    rawMode === "fixtures" ||
    (rawMode !== "live" && (params.has("preset") || params.has("fixture")))
      ? "fixtures"
      : "live";

  return { mode, presetId, role, scenarioId, seed, fixtureKind };
}

function buildSaveStorageKey(mode: SessionMode, scenarioId: string, role: Role): string {
  return `starcell_save_v1:${mode}:${scenarioId}:${role}`;
}

function computeInsurgentVp(
  observed: PlaybackState["displayedObserved"],
  catalog: PublicCatalog | null,
): { readonly vp: number; readonly threshold: number } {
  const threshold = catalog?.victorySchedule.vpThreshold ?? 12;
  if (observed === null || catalog === null) {
    return { vp: 0, threshold };
  }
  const s = catalog.victorySchedule;
  let vp = 0;
  for (const p of observed.planets ?? []) {
    if (p.controlState === "insurgent_controlled") {
      vp += s.insurgentControlledPlanet;
    } else if (p.controlState === "rebellion") {
      vp += s.rebellionPlanet;
    } else if (p.loyalty === -2) {
      vp += s.unrestNonRebellionPlanet;
    } else if (p.loyalty === 2) {
      vp += s.patrioticPlanet;
    }
  }
  if (observed.turnContext?.intelObjective.insurgent) {
    vp += s.insurgentIntelObjective;
  }
  if (observed.turnContext?.intelObjective.hegemony) {
    vp += s.hegemonyIntelObjective;
  }
  return { vp, threshold };
}

export function App({ clientFactory }: AppProps) {
  const initial = useMemo(() => parseInitialParams(), []);
  const [sessionMode, setSessionMode] = useState<SessionMode>(initial.mode);
  const [presetId, setPresetId] = useState<DemoPresetId>(initial.presetId);
  const [seatRole, setSeatRole] = useState<Role>(initial.role);
  const [scenarioId, setScenarioId] = useState<string>(initial.scenarioId);
  const [seed, setSeed] = useState<string>(initial.seed);
  const [fixtureKind, setFixtureKind] = useState<DecisionKind | undefined>(initial.fixtureKind);

  const [session, setSession] = useState<SeatSession<Role> | null>(null);
  const [catalog, setCatalog] = useState<PublicCatalog | null>(null);
  const [playback, setPlayback] = useState<PlaybackState>(() => createPlaybackState("Normal"));
  const [seededEvents, setSeededEvents] = useState<readonly EventLogEntry[]>([]);
  const [statusMessage, setStatusMessage] = useState<string>("");

  const [viewMode, setViewMode] = useState<"map" | "list">("map");
  const [rightTab, setRightTab] = useState<RightPanelTab>("inspect");
  const [rightPanelOpenMobile, setRightPanelOpenMobile] = useState<boolean>(false);
  const [selectedPlanetId, setSelectedPlanetId] = useState<string>("planet_01");
  const [selectedEnvironId, setSelectedEnvironId] = useState<string>("env_01");

  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [helpOpen, setHelpOpen] = useState<boolean>(false);
  const [suppressedItemTriggers, setSuppressedItemTriggers] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );

  const [shortcutsEnabled, setShortcutsEnabled] = useState<boolean>(true);
  const [shortcuts, setShortcuts] = useState<ShortcutMap>({
    toggleView: "l",
    openDecision: "d",
    undo: "u",
    openHelp: "?",
    skipPlayback: "s",
  });

  const openDrawerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const openHelpTriggerRef = useRef<HTMLButtonElement | null>(null);

  // Bind strictly to a single SeatClient<R> session (Live Solo vs. AI or Fixture Preview)
  useEffect(() => {
    const created = clientFactory({
      mode: sessionMode,
      role: seatRole,
      scenarioId,
      seed,
      presetId,
      ...(fixtureKind !== undefined ? { fixtureKind } : {}),
    });
    setSession(created);
    setDrawerOpen(false);
    setStatusMessage("");

    let cancelled = false;
    void created.client.getView().then(async (roleView) => {
      if (cancelled) return;
      setCatalog(roleView.catalog);
      setPlayback((prev) =>
        createPlaybackState(prev.speed, roleView.observed, roleView.view),
      );
      const firstPlanet = roleView.observed.planets?.[0];
      const firstEnviron = firstPlanet?.environs[0];
      if (firstPlanet !== undefined) {
        setSelectedPlanetId(firstPlanet.id);
      }
      if (firstEnviron !== undefined) {
        setSelectedEnvironId(firstEnviron.id);
      }
      const existingEvents = await created.client.getEvents(0);
      if (!cancelled) {
        setSeededEvents(existingEvents);
      }
    });

    const unsubscribe = created.client.subscribe((update) => {
      if (update.beats.length > 0) {
        setStatusMessage("");
      }
      setPlayback((prev) => enqueueViewUpdate(prev, update));
    });

    return () => {
      cancelled = true;
      unsubscribe();
      created.dispose?.();
    };
  }, [clientFactory, sessionMode, seatRole, scenarioId, seed, presetId, fixtureKind]);

  // Step through queued PresentationBeats according to playback speed
  useEffect(() => {
    if (playback.queue.length === 0) {
      return;
    }
    const delay = PLAYBACK_DELAY_MS[playback.speed];
    if (delay === 0) {
      setPlayback((prev) => skipAllPlaybackBeats(prev));
      return;
    }
    const timer = window.setTimeout(() => {
      setPlayback((prev) => advancePlaybackBeat(prev));
    }, delay);
    return () => window.clearTimeout(timer);
  }, [playback.queue.length, playback.speed, playback.applied.length]);

  const observed = playback.displayedObserved;
  const activePrompt = observed?.visiblePrompts?.[0] ?? null;
  const activePresentation =
    activePrompt !== null ? getDecisionPresentation(activePrompt.kind) : null;
  const activeCopy = activePrompt !== null ? getDecisionCopy(activePrompt.kind) : null;

  const activeLegal = useMemo(() => {
    if (
      activePrompt === null ||
      observed === null ||
      catalog === null ||
      session?.legalFor === undefined
    ) {
      return null;
    }
    return session.legalFor(observed, activePrompt, catalog);
  }, [activePrompt, observed, catalog, session]);

  const legalPassAction = useMemo(
    () => (activeLegal !== null ? findLegalPassAction(activeLegal) : null),
    [activeLegal],
  );

  const handleSubmitAction = useCallback(
    async (action: GameAction) => {
      if (session === null || activePrompt === null || playback.latestView === null) {
        return;
      }
      const result = await session.client.submit({
        expectedView: playback.latestView as ViewVersion<Role>,
        promptId: activePrompt.promptId,
        action,
      });
      if (!result.ok) {
        setStatusMessage(`Submission rejected (${result.code}): ${result.message}`);
      } else {
        setStatusMessage(`Submitted ${action.kind}.`);
      }
    },
    [session, activePrompt, playback.latestView],
  );

  const handleUndo = useCallback(async () => {
    if (session === null || playback.latestView === null) {
      return;
    }
    const result = await session.client.undo(playback.latestView as ViewVersion<Role>);
    if (!result.ok) {
      setStatusMessage(`Undo unavailable (${result.code}): ${result.message}`);
    } else {
      setStatusMessage("Undid last reversible step.");
    }
  }, [session, playback.latestView]);

  const handleSave = useCallback(async () => {
    if (session?.storage === null || session?.storage === undefined) {
      setStatusMessage("Local save storage unavailable for this session.");
      return;
    }
    const blob = await session.storage.exportSave();
    if (typeof window !== "undefined") {
      try {
        const key = buildSaveStorageKey(sessionMode, scenarioId, seatRole);
        window.localStorage.setItem(key, encodeOpaqueSaveEnvelope(blob));
      } catch {
        // Ignore quota errors in constrained environments
      }
    }
    setStatusMessage(`Saved snapshot (checksum ${blob.checksum.slice(0, 12)}).`);
  }, [session, sessionMode, scenarioId, seatRole]);

  const handleLoad = useCallback(async () => {
    if (session?.storage === null || session?.storage === undefined) {
      setStatusMessage("Local save storage unavailable for this session.");
      return;
    }
    if (typeof window === "undefined") {
      return;
    }
    const key = buildSaveStorageKey(sessionMode, scenarioId, seatRole);
    const raw = window.localStorage.getItem(key);
    if (raw === null) {
      setStatusMessage("No saved snapshot found for this scenario and seat.");
      return;
    }
    const blob = decodeOpaqueSaveEnvelope(raw);
    if (blob === null) {
      setStatusMessage("Saved snapshot could not be decoded.");
      return;
    }
    try {
      await session.storage.importSave(blob);
      const roleView = await session.client.getView();
      const events = await session.client.getEvents(0);
      setCatalog(roleView.catalog);
      setSeededEvents(events);
      setPlayback((prev) =>
        createPlaybackState(prev.speed, roleView.observed, roleView.view),
      );
      setStatusMessage(`Loaded snapshot (Turn ${roleView.observed.turn}, Rev ${roleView.view.revision}).`);
    } catch (err) {
      setStatusMessage(
        `Load failed: ${err instanceof Error ? err.message : "invalid snapshot"}`,
      );
    }
  }, [session, sessionMode, scenarioId, seatRole]);

  const handleCloseDrawer = useCallback(() => setDrawerOpen(false), []);
  const handleCloseHelp = useCallback(() => setHelpOpen(false), []);

  const handleSpeedChange = useCallback((speed: PlaybackSpeed) => {
    setPlayback((prev) => setPlaybackSpeed(prev, speed));
  }, []);

  const handleToggleSuppress = useCallback((triggerId: string, suppressed: boolean) => {
    setSuppressedItemTriggers((prev) => {
      const next = new Set(prev);
      if (suppressed) {
        next.add(triggerId);
      } else {
        next.delete(triggerId);
      }
      return next;
    });
  }, []);

  // Remappable & disableable single-key shortcuts (ignored inside text fields)
  useEffect(() => {
    if (!shortcutsEnabled) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target !== null &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }
      const key = e.key.toLowerCase();
      if (key === shortcuts.toggleView) {
        e.preventDefault();
        setViewMode((prev) => (prev === "map" ? "list" : "map"));
      } else if (key === shortcuts.openDecision && activePrompt !== null) {
        e.preventDefault();
        setDrawerOpen(true);
      } else if (key === shortcuts.undo && observed?.undoStatus?.available) {
        e.preventDefault();
        void handleUndo();
      } else if (key === shortcuts.skipPlayback && playback.queue.length > 0) {
        e.preventDefault();
        setPlayback((prev) => skipAllPlaybackBeats(prev));
      } else if (e.key === shortcuts.openHelp || key === shortcuts.openHelp) {
        e.preventDefault();
        setHelpOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    shortcutsEnabled,
    shortcuts,
    activePrompt,
    observed?.undoStatus?.available,
    handleUndo,
    playback.queue.length,
  ]);

  if (observed === null || catalog === null) {
    return (
      <main class="sp-shell" style="padding:24px;">
        <p>Initializing bound SeatClient…</p>
      </main>
    );
  }

  const activeTurnRole = observed.turnContext?.activeTurnRole ?? observed.viewerRole;
  const decidingRole = activePrompt?.role ?? activeTurnRole;
  const liveVictoryPreview =
    session?.queries !== undefined ? session.queries.explainVictory(observed, catalog) : null;
  const vpInfo =
    liveVictoryPreview !== null && liveVictoryPreview.kind === "exact"
      ? {
          vp: liveVictoryPreview.value.insurgentVp,
          threshold: liveVictoryPreview.value.vpThreshold,
        }
      : computeInsurgentVp(observed, catalog);
  const liveAnnouncement = statusMessage || playback.lastAnnouncement;

  return (
    <div
      class="sp-shell"
      data-viewer-role={observed.viewerRole}
      data-session-mode={sessionMode}
    >
      {/* Polite ARIA live region for dice / beat / result announcements */}
      <div class="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="aria-live-region">
        {liveAnnouncement}
      </div>

      {/* 48px Header */}
      <header class="sp-header" aria-label="Game header">
        <div class="sp-header-group">
          <span class="sp-brand">Starcell Survey</span>
          <span class="sp-pill" data-testid="turn-indicator">
            {`Turn ${observed.turn}/${observed.turnContext?.turnLimit ?? catalog.turnLimit}`}
          </span>
          <span class="sp-pill sp-pill-vp" data-testid="vp-tracker">
            {`Insurgent VP ${vpInfo.vp}/${vpInfo.threshold}`}
          </span>

          <label class="sr-only" for="sp-mode-select">
            Session Mode
          </label>
          <select
            id="sp-mode-select"
            aria-label="Session Mode"
            value={sessionMode}
            onChange={(e) =>
              setSessionMode((e.currentTarget as HTMLSelectElement).value as SessionMode)
            }
          >
            <option value="live">Live Solo vs. AI</option>
            <option value="fixtures">Fixture Preview</option>
          </select>

          {sessionMode === "live" ? (
            <>
              <label class="sr-only" for="sp-scenario-select">
                Scenario
              </label>
              <select
                id="sp-scenario-select"
                aria-label="Scenario"
                value={scenarioId}
                onChange={(e) =>
                  setScenarioId((e.currentTarget as HTMLSelectElement).value)
                }
              >
                {BUNDLED_SCENARIO_OPTIONS.map((scn) => (
                  <option key={scn.id} value={scn.id}>
                    {scn.label}
                  </option>
                ))}
              </select>

              <label class="sr-only" for="sp-role-select">
                Playable Faction
              </label>
              <select
                id="sp-role-select"
                aria-label="Playable Faction"
                value={seatRole}
                onChange={(e) =>
                  setSeatRole((e.currentTarget as HTMLSelectElement).value as Role)
                }
              >
                <option value="insurgent">Insurgent</option>
                <option value="hegemony">Hegemony</option>
              </select>
            </>
          ) : (
            <>
              <label class="sr-only" for="sp-preset-select">
                Demo Preset
              </label>
              <select
                id="sp-preset-select"
                aria-label="Demo Preset"
                value={presetId}
                onChange={(e) => {
                  setFixtureKind(undefined);
                  setPresetId((e.currentTarget as HTMLSelectElement).value as DemoPresetId);
                }}
              >
                <option value="u1_orbital">U1 Orbital Survey</option>
                <option value="u2_movement_privacy">U2 Movement & Privacy</option>
                <option value="u3_search_combat_items">U3 Search, Combat & Items</option>
                <option value="u4_rebellion_missions">U4 Rebellion & Missions</option>
                <option value="u5_full_loop">U5 Full Solo Loop</option>
              </select>
            </>
          )}
        </div>

        <div class="sp-header-group">
          <label class="sr-only" for="sp-speed-select">
            Playback Speed
          </label>
          <select
            id="sp-speed-select"
            aria-label="Playback Speed"
            value={playback.speed}
            onChange={(e) =>
              handleSpeedChange((e.currentTarget as HTMLSelectElement).value as PlaybackSpeed)
            }
          >
            {PLAYBACK_SPEEDS.map((spd) => (
              <option key={spd} value={spd}>
                {`Speed: ${spd}`}
              </option>
            ))}
          </select>

          <button
            type="button"
            class={viewMode === "list" ? "sp-btn-active" : ""}
            aria-pressed={viewMode === "list"}
            onClick={() => setViewMode((prev) => (prev === "map" ? "list" : "map"))}
          >
            {viewMode === "map" ? "List View" : "Map View"}
          </button>

          <button
            type="button"
            disabled={!(observed.undoStatus?.available ?? false)}
            data-undo-reason={observed.undoStatus?.blockedReason ?? ""}
            title={
              observed.undoStatus?.available
                ? "Undo last reversible step"
                : `Undo blocked (${observed.undoStatus?.blockedReason ?? "no_reversible_checkpoint"})`
            }
            onClick={() => void handleUndo()}
          >
            Undo
          </button>

          <button type="button" onClick={() => void handleSave()}>
            Save
          </button>

          {sessionMode === "live" && (
            <button type="button" onClick={() => void handleLoad()}>
              Load
            </button>
          )}

          <button
            ref={openHelpTriggerRef}
            type="button"
            aria-label="Help and Keyboard Shortcuts"
            onClick={() => setHelpOpen(true)}
          >
            ?
          </button>

          <button
            type="button"
            class="sp-panel-drawer-toggle"
            aria-expanded={rightPanelOpenMobile}
            onClick={() => setRightPanelOpenMobile((prev) => !prev)}
          >
            Panel
          </button>
        </div>
      </header>

      {/* 56px Phase Rail separating Whose Turn from Who Decides */}
      <nav class="sp-phase-rail" aria-label="Phase rail">
        <div class="sp-phase-roles">
          <div class="sp-role-indicator" data-testid="active-turn-role">
            <span class="sp-role-label">Whose Turn</span>
            <span
              class={
                activeTurnRole === "insurgent"
                  ? "sp-chip sp-chip-insurgent"
                  : "sp-chip sp-chip-hegemony"
              }
            >
              {activeTurnRole === "insurgent" ? "INSURGENT TURN" : "HEGEMONY TURN"}
            </span>
          </div>

          <div class="sp-role-indicator" data-testid="deciding-role">
            <span class="sp-role-label">Who Decides</span>
            <span
              class={
                decidingRole === "insurgent"
                  ? "sp-chip sp-chip-insurgent"
                  : "sp-chip sp-chip-hegemony"
              }
            >
              {decidingRole === "insurgent" ? "INSURGENT DECIDES" : "HEGEMONY DECIDES"}
            </span>
          </div>
        </div>

        <ol class="sp-phase-steps" aria-label="Turn phases">
          {(["ops", "search", "missions", "interphase"] as const).map((ph) => {
            const current =
              observed.phase.startsWith(ph) ||
              (ph === "ops" && (observed.phase === "turn" || observed.phase === "setup" || observed.phase === "base" || observed.phase === "reaction" || observed.phase === "combat")) ||
              (ph === "search" && observed.phase === "opcombat") ||
              (ph === "missions" && observed.phase === "rebellion");
            return (
              <li
                key={ph}
                class="sp-phase-step"
                aria-current={current ? "step" : undefined}
              >
                {ph === "ops"
                  ? "A. Operations"
                  : ph === "search"
                    ? "B. Search"
                    : ph === "missions"
                      ? "C. Missions"
                      : "Interphase"}
              </li>
            );
          })}
        </ol>
      </nav>

      {/* Main Content Area */}
      <main class="sp-main">
        {/* Optional Left Rail (>= 1600px) */}
        <aside class="sp-left-rail" aria-label="System objectives and seat info">
          <section class="sp-section">
            <h3>Bound Seat</h3>
            <div class="sp-muted" data-testid="session-mode-label">
              {session?.modeLabel ?? "SeatClient"}
            </div>
            <div>
              <strong>{`Seat: ${observed.viewerRole === "insurgent" ? "Insurgent" : "Hegemony"}`}</strong>
            </div>
            <label style="display:flex;flex-direction:column;gap:4px;margin-top:6px;">
              <span class="sp-muted">Solo Seat Selection</span>
              <select
                aria-label="Solo Seat Selection"
                value={seatRole}
                onChange={(e) => setSeatRole((e.currentTarget as HTMLSelectElement).value as Role)}
              >
                <option value="insurgent">Play Solo as Insurgent</option>
                <option value="hegemony">Play Solo as Hegemony</option>
              </select>
            </label>
            {sessionMode === "live" && (
              <label style="display:flex;flex-direction:column;gap:4px;margin-top:6px;">
                <span class="sp-muted">Deterministic Seed</span>
                <input
                  type="text"
                  aria-label="Deterministic Seed"
                  value={seed}
                  onChange={(e) => setSeed((e.currentTarget as HTMLInputElement).value)}
                />
              </label>
            )}
          </section>

          <section class="sp-section">
            <h3>Victory Objectives</h3>
            <div class="sp-muted">{`Scenario: ${catalog.scenarioName}`}</div>
            <div class="sp-muted">{`Insurgent Target: >= ${vpInfo.threshold} VP`}</div>
            <div class="sp-muted">{`Deck Draw Pile: ${observed.deckSummary?.drawPileCount ?? 0}`}</div>
          </section>
        </aside>

        {/* Center Orbital Map or Accessible List View */}
        <div class="sp-center">
          {viewMode === "map" ? (
            <StarSystemMap
              observed={observed}
              catalog={catalog}
              selectedPlanetId={selectedPlanetId}
              selectedEnvironId={selectedEnvironId}
              onSelectEnviron={(pId, eId) => {
                setSelectedPlanetId(pId);
                setSelectedEnvironId(eId);
              }}
            />
          ) : (
            <ListViewTable
              observed={observed}
              catalog={catalog}
              selectedEnvironId={selectedEnvironId}
              onSelectEnviron={(pId, eId) => {
                setSelectedPlanetId(pId);
                setSelectedEnvironId(eId);
              }}
            />
          )}
        </div>

        {/* 336px Right Panel (Inspect | Roster | Log) */}
        <RightPanel
          openMobile={rightPanelOpenMobile}
          activeTab={rightTab}
          onSelectTab={setRightTab}
          observed={observed}
          catalog={catalog}
          queries={session?.queries ?? null}
          selectedPlanetId={selectedPlanetId}
          selectedEnvironId={selectedEnvironId}
          playbackLog={playback.applied}
          seededEvents={seededEvents}
        />
      </main>

      {/* 64px Bottom Action Bar */}
      <footer class="sp-action-bar" aria-label="Action bar">
        <div class="sp-action-summary" data-testid="action-bar-summary">
          {observed.phase === "game_over" ? (
            <>
              <strong>
                {`Match Complete — ${
                  vpInfo.vp >= vpInfo.threshold ? "Insurgent Victory" : "Hegemony Victory"
                }`}
              </strong>
              <span class="sp-muted">{`Final Insurgent VP: ${vpInfo.vp}/${vpInfo.threshold}`}</span>
            </>
          ) : activePrompt !== null && activeCopy !== null ? (
            <>
              <strong>{activeCopy.title}</strong>
              <span class="sp-muted">
                {`${activePrompt.kind} · Surface: ${activePresentation?.surface ?? "slideover"} · ${
                  playback.inputUnlocked ? "Ready for input" : `Playing beat (${playback.queue.length} queued)`
                }`}
              </span>
            </>
          ) : (
            <>
              <strong>{sessionMode === "live" ? "Opponent AI Resolving…" : "Phase Step Complete"}</strong>
              <span class="sp-muted">{statusMessage || "No pending decisions for this seat."}</span>
            </>
          )}
        </div>

        <div class="sp-action-controls">
          {playback.queue.length > 0 && (
            <button
              type="button"
              onClick={() => setPlayback((prev) => skipAllPlaybackBeats(prev))}
            >
              Skip Beats
            </button>
          )}

          {activePrompt !== null && activeCopy !== null && (
            <>
              <button
                ref={openDrawerTriggerRef}
                type="button"
                class="sp-btn-primary"
                data-role={observed.viewerRole}
                disabled={!playback.inputUnlocked}
                onClick={() => setDrawerOpen(true)}
              >
                {`Open ${activeCopy.title}`}
              </button>

              {activePresentation?.passLabel !== null &&
                activePresentation?.passLabel !== undefined &&
                (sessionMode === "fixtures" || legalPassAction !== null) && (
                  <button
                    type="button"
                    disabled={!playback.inputUnlocked}
                    onClick={() => {
                      if (sessionMode === "live" && legalPassAction !== null) {
                        void handleSubmitAction(legalPassAction);
                        return;
                      }
                      void handleSubmitAction({
                        kind: activePrompt.kind,
                        payload: {
                          pass: true,
                          summary: `${activePresentation.passLabel} (${activePrompt.kind})`,
                        },
                      });
                    }}
                  >
                    {activePresentation.passLabel}
                  </button>
                )}
            </>
          )}
        </div>
      </footer>

      {/* Accessible Slide-Over Decision Drawer */}
      <DecisionDrawer
        open={drawerOpen}
        prompt={activePrompt}
        observed={observed}
        catalog={catalog}
        legal={activeLegal}
        queries={session?.queries ?? null}
        inputUnlocked={playback.inputUnlocked}
        suppressedItemTriggers={suppressedItemTriggers}
        onToggleSuppressItemTrigger={handleToggleSuppress}
        onSubmitAction={(action) => void handleSubmitAction(action)}
        onClose={handleCloseDrawer}
        returnFocusEl={openDrawerTriggerRef.current}
      />

      {/* Accessible Help & Shortcuts Dialog */}
      <HelpDialog
        open={helpOpen}
        shortcutsEnabled={shortcutsEnabled}
        shortcuts={shortcuts}
        onToggleShortcutsEnabled={setShortcutsEnabled}
        onUpdateShortcut={(key, val) => setShortcuts((prev) => ({ ...prev, [key]: val }))}
        onClose={handleCloseHelp}
        returnFocusEl={openHelpTriggerRef.current}
      />
    </div>
  );
}
