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
import type {
  DemoPresetId,
  SeatClientFactory,
  SeatSession,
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

function parseInitialParams(): {
  readonly presetId: DemoPresetId;
  readonly role: Role;
  readonly scenarioId: string;
  readonly fixtureKind: DecisionKind | undefined;
} {
  if (typeof window === "undefined") {
    return {
      presetId: "u1_orbital",
      role: "insurgent",
      scenarioId: "scn_spark",
      fixtureKind: undefined,
    };
  }
  const params = new URLSearchParams(window.location.search);
  const rawPreset = params.get("preset") as DemoPresetId | null;
  const presetId: DemoPresetId =
    rawPreset !== null && VALID_PRESETS.includes(rawPreset) ? rawPreset : "u1_orbital";
  const rawRole = params.get("role");
  const role: Role = rawRole === "hegemony" ? "hegemony" : "insurgent";
  const scenarioId = params.get("scenario") ?? "scn_spark";
  const rawFixture = params.get("fixture") as DecisionKind | null;
  const fixtureKind =
    rawFixture !== null && (ALL_DECISION_KINDS as readonly string[]).includes(rawFixture)
      ? rawFixture
      : undefined;
  return { presetId, role, scenarioId, fixtureKind };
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
  const [presetId, setPresetId] = useState<DemoPresetId>(initial.presetId);
  const [seatRole, setSeatRole] = useState<Role>(initial.role);
  const [scenarioId] = useState<string>(initial.scenarioId);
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

  // Bind strictly to a single SeatClient<R> session
  useEffect(() => {
    const created = clientFactory({
      role: seatRole,
      scenarioId,
      presetId,
      ...(fixtureKind !== undefined ? { fixtureKind } : {}),
    });
    setSession(created);
    setDrawerOpen(false);

    let cancelled = false;
    void created.client.getView().then(async (roleView) => {
      if (cancelled) return;
      setCatalog(roleView.catalog);
      setPlayback((prev) =>
        createPlaybackState(prev.speed, roleView.observed, roleView.view),
      );
      const existingEvents = await created.client.getEvents(0);
      if (!cancelled) {
        setSeededEvents(existingEvents);
      }
    });

    const unsubscribe = created.client.subscribe((update) => {
      setPlayback((prev) => enqueueViewUpdate(prev, update));
    });

    return () => {
      cancelled = true;
      unsubscribe();
      created.dispose?.();
    };
  }, [clientFactory, seatRole, scenarioId, presetId, fixtureKind]);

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
    setStatusMessage(`Saved snapshot (checksum ${blob.checksum}).`);
  }, [session]);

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
  const vpInfo = computeInsurgentVp(observed, catalog);
  const liveAnnouncement = playback.lastAnnouncement || statusMessage;

  return (
    <div class="sp-shell" data-viewer-role={observed.viewerRole}>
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
            onClick={() => void handleUndo()}
          >
            Undo
          </button>

          <button type="button" onClick={() => void handleSave()}>
            Save
          </button>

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
            <div class="sp-muted">{session?.modeLabel ?? "SeatClient"}</div>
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
          selectedPlanetId={selectedPlanetId}
          selectedEnvironId={selectedEnvironId}
          playbackLog={playback.applied}
          seededEvents={seededEvents}
        />
      </main>

      {/* 64px Bottom Action Bar */}
      <footer class="sp-action-bar" aria-label="Action bar">
        <div class="sp-action-summary">
          {activePrompt !== null && activeCopy !== null ? (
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
              <strong>Phase Step Complete</strong>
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

              {activePresentation?.passLabel !== null && activePresentation?.passLabel !== undefined && (
                <button
                  type="button"
                  disabled={!playback.inputUnlocked}
                  onClick={() =>
                    void handleSubmitAction({
                      kind: activePrompt.kind,
                      payload: {
                        pass: true,
                        summary: `${activePresentation.passLabel} (${activePrompt.kind})`,
                      },
                    })
                  }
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
