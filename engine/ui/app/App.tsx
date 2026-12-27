import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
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
  findLegalPassAction,
  isTriggerSuppressedForTurn,
  mapPhaseToRailStep,
  pruneSuppressedTriggersForTurn,
  resolveDecidingRole,
  resolveItemRespondTriggerKey,
  resolveTerminalOutcome,
  setTriggerSuppressedForTurn,
  type SuppressedTriggerMap,
} from "../view-model/live-decision.js";
import {
  advancePlaybackBeat,
  createPlaybackState,
  enqueueViewUpdate,
  PLAYBACK_DELAY_MS,
  PLAYBACK_SPEEDS,
  resolveBeatDisplaySummary,
  setPlaybackSpeed,
  skipAllPlaybackBeats,
  type PlaybackSpeed,
  type PlaybackState,
} from "../view-model/playback.js";
import { createFixtureLocalPersistence } from "./fixture-client.js";
import { BUNDLED_SCENARIO_OPTIONS } from "./campaign-bundle.js";
import type {
  AiTurnStatus,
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
  const [statusToast, setStatusToast] = useState<{
    readonly message: string;
    readonly tone: "info" | "error";
  } | null>(null);
  const [drawerRejectionMessage, setDrawerRejectionMessage] = useState<string | null>(null);
  const [initError, setInitError] = useState<string | null>(null);
  const [initAttempt, setInitAttempt] = useState<number>(0);
  const [submitSeq, setSubmitSeq] = useState<number>(0);
  const [lastSubmittedKind, setLastSubmittedKind] = useState<string>("");

  const [viewMode, setViewMode] = useState<"map" | "list">("map");
  const [rightTab, setRightTab] = useState<RightPanelTab>("inspect");
  const [rightPanelOpenMobile, setRightPanelOpenMobile] = useState<boolean>(false);
  const [selectedPlanetId, setSelectedPlanetId] = useState<string>("planet_01");
  const [selectedEnvironId, setSelectedEnvironId] = useState<string>("env_01");

  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [helpOpen, setHelpOpen] = useState<boolean>(false);
  const [suppressedItemTriggers, setSuppressedItemTriggers] = useState<SuppressedTriggerMap>({});
  const [aiStatus, setAiStatus] = useState<AiTurnStatus>({
    state: "idle",
    message: null,
    failures: 0,
  });
  const [storageRecoveryMessage, setStorageRecoveryMessage] = useState<string | null>(null);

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
  const actionBarRef = useRef<HTMLElement | null>(null);
  const importFileInputRef = useRef<HTMLInputElement | null>(null);
  const catalogRef = useRef<PublicCatalog | null>(null);
  catalogRef.current = catalog;
  const lastAutoSuppressedPromptIdRef = useRef<string | null>(null);
  const suppressedEditedPromptIdRef = useRef<string | null>(null);
  const modalOpenRef = useRef<boolean>(false);
  modalOpenRef.current = drawerOpen || helpOpen;

  const notifyUserStatus = useCallback(
    (message: string, tone: "info" | "error" = "info", showVisibleToast = true) => {
      setStatusMessage(message);
      if (showVisibleToast) {
        setStatusToast({ message, tone });
      }
    },
    [],
  );

  const effectivePersistence = useMemo(() => {
    if (session === null) {
      return null;
    }
    if (session.localPersistence !== undefined && session.localPersistence !== null) {
      return session.localPersistence;
    }
    if (session.storage !== null) {
      return createFixtureLocalPersistence(session.storage);
    }
    return null;
  }, [session]);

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
    setStatusToast(null);
    setDrawerRejectionMessage(null);
    setInitError(null);
    setStorageRecoveryMessage(null);
    setSuppressedItemTriggers({});
    setAiStatus({ state: "idle", message: null, failures: 0 });
    lastAutoSuppressedPromptIdRef.current = null;
    suppressedEditedPromptIdRef.current = null;

    let cancelled = false;
    void created.client
      .getView()
      .then(async (roleView) => {
        if (cancelled) return;
        catalogRef.current = roleView.catalog;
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
      })
      .catch(() => {
        if (!cancelled) {
          const msg = "Failed to initialize bound seat view.";
          setInitError(msg);
          notifyUserStatus(msg, "error", true);
        }
      });

    const unsubscribe = created.client.subscribe((update) => {
      setPlayback((prev) => enqueueViewUpdate(prev, update, catalogRef.current));
    });

    const unsubscribeAiStatus = created.onAiStatusChange?.((nextStatus) => {
      if (!cancelled) {
        setAiStatus(nextStatus);
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
      unsubscribeAiStatus?.();
      created.dispose?.();
    };
  }, [clientFactory, sessionMode, seatRole, scenarioId, seed, presetId, fixtureKind, initAttempt, notifyUserStatus]);

  // Step through queued PresentationBeats according to playback speed
  useEffect(() => {
    if (playback.queue.length === 0) {
      return;
    }
    const delay = PLAYBACK_DELAY_MS[playback.speed];
    if (delay === 0) {
      setPlayback((prev) => skipAllPlaybackBeats(prev, catalogRef.current));
      return;
    }
    const timer = window.setTimeout(() => {
      setPlayback((prev) => advancePlaybackBeat(prev, catalogRef.current));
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
    try {
      return session.legalFor(observed, activePrompt, catalog);
    } catch {
      return null;
    }
  }, [activePrompt, observed, catalog, session]);

  const legalPassAction = useMemo(
    () => (activeLegal !== null ? findLegalPassAction(activeLegal) : null),
    [activeLegal],
  );

  const handleSubmitAction = useCallback(
    async (action: GameAction): Promise<boolean> => {
      if (session === null || activePrompt === null || playback.latestView === null) {
        return false;
      }
      const result = await session.client.submit({
        expectedView: playback.latestView as ViewVersion<Role>,
        promptId: activePrompt.promptId,
        action,
      });
      setSubmitSeq((n) => n + 1);
      if (!result.ok) {
        const msg = `Submission rejected (${result.code}): ${result.message}`;
        setLastSubmittedKind("");
        setDrawerRejectionMessage(msg);
        notifyUserStatus(msg, "error", true);
        return false;
      }
      setDrawerOpen(false);
      setDrawerRejectionMessage(null);
      setLastSubmittedKind(action.kind);
      setStatusMessage(`Submitted ${action.kind}.`);
      setStatusToast((prev) => (prev?.tone === "error" ? null : prev));
      return true;
    },
    [session, activePrompt, playback.latestView, notifyUserStatus],
  );

  const handleUndo = useCallback(async () => {
    if (session === null || playback.latestView === null) {
      return;
    }
    const result = await session.client.undo(playback.latestView as ViewVersion<Role>);
    if (!result.ok) {
      notifyUserStatus(`Undo unavailable (${result.code}): ${result.message}`, "error", true);
    } else {
      notifyUserStatus("Undid last reversible step.", "info", true);
    }
  }, [session, playback.latestView, notifyUserStatus]);

  // Turn-scoped pruning for "Don't ask again this turn" item.respond suppressions
  useEffect(() => {
    if (observed === null) {
      return;
    }
    setSuppressedItemTriggers((prev) => pruneSuppressedTriggersForTurn(prev, observed.turn));
  }, [observed?.turn]);

  // Auto-pass suppressed item.respond triggers for subsequent prompts in the same turn
  useEffect(() => {
    if (
      session === null ||
      observed === null ||
      activePrompt === null ||
      activePrompt.kind !== "item.respond" ||
      !playback.inputUnlocked ||
      drawerOpen
    ) {
      return;
    }
    const triggerKey = resolveItemRespondTriggerKey(activePrompt);
    if (
      !isTriggerSuppressedForTurn(suppressedItemTriggers, triggerKey, observed.turn) ||
      lastAutoSuppressedPromptIdRef.current === activePrompt.promptId ||
      suppressedEditedPromptIdRef.current === activePrompt.promptId
    ) {
      return;
    }
    lastAutoSuppressedPromptIdRef.current = activePrompt.promptId;
    void handleSubmitAction({
      kind: "item.respond",
      payload: {
        pass: true,
        optOut: true,
        optOutTriggerKey: triggerKey,
        triggerKey,
        triggerId: triggerKey,
        summary: "Auto-passed suppressed item response for this turn.",
      },
    });
  }, [
    session,
    observed,
    activePrompt,
    playback.inputUnlocked,
    drawerOpen,
    suppressedItemTriggers,
    handleSubmitAction,
  ]);

  const handleExportSave = useCallback(async () => {
    if (effectivePersistence === null) {
      notifyUserStatus("Export unavailable for this session.", "error", true);
      return;
    }
    const exported = await effectivePersistence.exportOpaqueDownloadPayload();
    if (!exported.ok) {
      notifyUserStatus(exported.message, "error", true);
      return;
    }
    if (typeof window !== "undefined" && typeof document !== "undefined") {
      try {
        const blob = new Blob([exported.payload], { type: "text/plain;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = `starcell-${scenarioId}-${seatRole}.scsave`;
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
        URL.revokeObjectURL(url);
        setStorageRecoveryMessage(null);
        notifyUserStatus("Exported save snapshot file.", "info", true);
        return;
      } catch {
        notifyUserStatus("Export failed: unable to initiate file download.", "error", true);
        return;
      }
    }
    notifyUserStatus("Exported save snapshot.", "info", true);
  }, [effectivePersistence, scenarioId, seatRole, notifyUserStatus]);

  const handleSave = useCallback(async () => {
    if (effectivePersistence === null) {
      notifyUserStatus("Local save storage unavailable for this session.", "error", true);
      return;
    }
    const key = buildSaveStorageKey(sessionMode, scenarioId, seatRole);
    const result = await effectivePersistence.saveToLocalSlot(key);
    if (!result.ok) {
      notifyUserStatus(result.message, "error", true);
      setStorageRecoveryMessage(result.offerExport ? result.message : null);
      return;
    }
    setStorageRecoveryMessage(null);
    notifyUserStatus("Saved snapshot.", "info", true);
  }, [effectivePersistence, sessionMode, scenarioId, seatRole, notifyUserStatus]);

  const refreshAfterRestore = useCallback(
    async (verb: "Loaded" | "Imported") => {
      if (session === null) {
        return;
      }
      // Clear turn-scoped suppression preferences & prompt refs before restored prompts become actionable
      setSuppressedItemTriggers({});
      lastAutoSuppressedPromptIdRef.current = null;
      suppressedEditedPromptIdRef.current = null;
      setDrawerOpen(false);
      setDrawerRejectionMessage(null);
      const roleView = await session.client.getView();
      const events = await session.client.getEvents(0);
      catalogRef.current = roleView.catalog;
      setCatalog(roleView.catalog);
      setSeededEvents(events);
      setStorageRecoveryMessage(null);
      setPlayback((prev) =>
        createPlaybackState(prev.speed, roleView.observed, roleView.view),
      );
      notifyUserStatus(`${verb} snapshot (Turn ${roleView.observed.turn}).`, "info", true);
    },
    [session, notifyUserStatus],
  );

  const handleLoad = useCallback(async () => {
    if (effectivePersistence === null) {
      notifyUserStatus("Local save storage unavailable for this session.", "error", true);
      return;
    }
    const key = buildSaveStorageKey(sessionMode, scenarioId, seatRole);
    const result = await effectivePersistence.loadFromLocalSlot(key);
    if (!result.ok) {
      notifyUserStatus(result.message, "error", true);
      return;
    }
    try {
      await refreshAfterRestore("Loaded");
    } catch {
      notifyUserStatus("Load failed: unable to refresh session state.", "error", true);
    }
  }, [effectivePersistence, sessionMode, scenarioId, seatRole, refreshAfterRestore, notifyUserStatus]);

  const handleImportSaveText = useCallback(
    async (raw: string) => {
      if (effectivePersistence === null) {
        notifyUserStatus("Import unavailable for this session.", "error", true);
        return;
      }
      const result = await effectivePersistence.importOpaqueDownloadPayload(raw.trim());
      if (!result.ok) {
        notifyUserStatus(result.message, "error", true);
        return;
      }
      try {
        await refreshAfterRestore("Imported");
      } catch {
        notifyUserStatus("Import failed: unable to refresh session state.", "error", true);
      }
    },
    [effectivePersistence, refreshAfterRestore, notifyUserStatus],
  );

  const handleCloseDrawer = useCallback(() => {
    setDrawerOpen(false);
    setDrawerRejectionMessage(null);
  }, []);
  const handleCloseHelp = useCallback(() => setHelpOpen(false), []);

  const handleSpeedChange = useCallback((speed: PlaybackSpeed) => {
    setPlayback((prev) => setPlaybackSpeed(prev, speed, catalogRef.current));
  }, []);

  const handleToggleSuppress = useCallback(
    (triggerId: string, suppressed: boolean) => {
      if (observed === null) {
        return;
      }
      if (activePrompt !== null) {
        suppressedEditedPromptIdRef.current = activePrompt.promptId;
      }
      setSuppressedItemTriggers((prev) =>
        setTriggerSuppressedForTurn(prev, triggerId, observed.turn, suppressed),
      );
    },
    [observed, activePrompt],
  );

  // Keep live shortcut state in a ref so the window keydown listener is never detached across
  // drawer open/close or prompt transitions (eliminating async useEffect re-attachment races).
  const shortcutStateRef = useRef({
    shortcutsEnabled,
    shortcuts,
    drawerOpen,
    helpOpen,
    activePrompt,
    inputUnlocked: playback.inputUnlocked,
    undoAvailable: Boolean(observed?.undoStatus?.available),
    queueLength: playback.queue.length,
    handleUndo,
  });
  shortcutStateRef.current = {
    shortcutsEnabled,
    shortcuts,
    drawerOpen,
    helpOpen,
    activePrompt,
    inputUnlocked: playback.inputUnlocked,
    undoAvailable: Boolean(observed?.undoStatus?.available),
    queueLength: playback.queue.length,
    handleUndo,
  };

  // Remappable & disableable single-key shortcuts (suspended while any modal is open or inside text fields)
  useLayoutEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const st = shortcutStateRef.current;
      if (
        !st.shortcutsEnabled ||
        modalOpenRef.current ||
        st.drawerOpen ||
        st.helpOpen ||
        document.querySelector('[role="dialog"][aria-modal="true"]') !== null
      ) {
        return;
      }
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
      if (key === st.shortcuts.toggleView) {
        e.preventDefault();
        setViewMode((prev) => (prev === "map" ? "list" : "map"));
      } else if (key === st.shortcuts.openDecision && st.activePrompt !== null && st.inputUnlocked) {
        e.preventDefault();
        setDrawerOpen(true);
      } else if (key === st.shortcuts.undo && st.undoAvailable) {
        e.preventDefault();
        void st.handleUndo();
      } else if (key === st.shortcuts.skipPlayback && st.queueLength > 0) {
        e.preventDefault();
        setPlayback((prev) => skipAllPlaybackBeats(prev, catalogRef.current));
      } else if (e.key === st.shortcuts.openHelp || key === st.shortcuts.openHelp) {
        e.preventDefault();
        setHelpOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Close decision drawer automatically if the active prompt clears externally
  useEffect(() => {
    if (activePrompt === null && drawerOpen) {
      setDrawerOpen(false);
    }
  }, [activePrompt, drawerOpen]);

  // U-P2-6: When the next prompt unlocks while focus is resting on the action-bar fallback or body,
  // cleanly transfer focus to the newly unlocked decision trigger button.
  useEffect(() => {
    if (!playback.inputUnlocked || activePrompt === null || drawerOpen || helpOpen) {
      return;
    }
    const trigger = openDrawerTriggerRef.current;
    if (trigger === null || trigger.disabled) {
      return;
    }
    const activeEl = document.activeElement;
    if (activeEl === actionBarRef.current || activeEl === document.body) {
      trigger.focus();
    }
  }, [playback.inputUnlocked, activePrompt?.promptId, drawerOpen, helpOpen]);

  if (observed === null || catalog === null) {
    return (
      <main class="sp-shell" style="padding:24px;gap:12px;">
        <div
          class="sr-only"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="aria-live-region"
        >
          {initError ?? statusMessage}
        </div>
        {initError !== null ? (
          <div class="sp-alert-banner" role="alert" data-testid="init-error-banner">
            <span class="sp-alert-icon" aria-hidden="true">!</span>
            <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
              <span>{initError}</span>
              <button
                type="button"
                class="sp-btn-alert"
                onClick={() => setInitAttempt((n) => n + 1)}
              >
                Retry Initialization
              </button>
            </div>
          </div>
        ) : (
          <p>Initializing bound SeatClient…</p>
        )}
      </main>
    );
  }

  const activeTurnRole = observed.turnContext?.activeTurnRole ?? observed.viewerRole;
  // U-P2-11: Compute "Who Decides" from observed.pendingDecisions[0]?.role first
  const decidingRole = resolveDecidingRole(observed);
  const liveVictoryPreview =
    session?.queries !== undefined ? session.queries.explainVictory(observed, catalog) : null;
  const vpInfo =
    liveVictoryPreview !== null && liveVictoryPreview.kind === "exact"
      ? {
          vp: liveVictoryPreview.value.insurgentVp,
          threshold: liveVictoryPreview.value.vpThreshold,
        }
      : computeInsurgentVp(observed, catalog);
  const beatAnnouncement =
    playback.currentBeat !== null
      ? resolveBeatDisplaySummary(
          playback.currentBeat.kind,
          playback.currentBeat.summary,
          playback.currentBeat.detail,
          catalog,
        )
      : playback.lastAnnouncement;

  return (
    <div
      class="sp-shell"
      data-viewer-role={observed.viewerRole}
      data-session-mode={sessionMode}
    >
      {/* U-P2-4: Dedicated polite ARIA live region for action/save/load/undo/rejection status */}
      <div
        class="sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="aria-live-region"
        data-submit-seq={String(submitSeq)}
        data-last-submitted-kind={lastSubmittedKind}
      >
        {statusMessage}
      </div>

      {/* U-P2-3 & U-P2-4: Separate polite ARIA live region for formatted game beat results */}
      <div
        class="sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="aria-beat-region"
      >
        {beatAnnouncement}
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
            <>
              <button type="button" onClick={() => void handleLoad()}>
                Load
              </button>
              <button
                type="button"
                onClick={() => importFileInputRef.current?.click()}
              >
                Import Save
              </button>
              <input
                ref={importFileInputRef}
                type="file"
                accept=".scsave,text/plain"
                class="sr-only"
                aria-label="Import Save File"
                onChange={(e) => {
                  const input = e.currentTarget as HTMLInputElement;
                  const file = input.files?.[0];
                  input.value = "";
                  if (file === undefined) {
                    return;
                  }
                  void file
                    .text()
                    .then((text) => handleImportSaveText(text))
                    .catch(() =>
                      notifyUserStatus("Import failed: unable to read selected file.", "error", true),
                    );
                }}
              />
            </>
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
            const current = mapPhaseToRailStep(observed.phase) === ph;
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

      {/* Recoverable AI or Storage Failure Banners */}
      {aiStatus.state === "failed" && (
        <div
          class="sp-alert-banner"
          role="alert"
          data-testid="ai-failure-banner"
          style="margin:0 12px;align-items:center;justify-content:space-between;flex-wrap:wrap;"
        >
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="sp-alert-icon" aria-hidden="true">!</span>
            <span>{aiStatus.message ?? "Opponent AI failed to resolve its turn."}</span>
          </div>
          <div class="sp-chip-row">
            <button
              type="button"
              class="sp-btn-alert"
              onClick={() => session?.retryAiTurn?.()}
            >
              Retry AI Turn
            </button>
            <button type="button" onClick={() => void handleExportSave()}>
              Export Save
            </button>
          </div>
        </div>
      )}

      {storageRecoveryMessage !== null && (
        <div
          class="sp-alert-banner"
          role="alert"
          data-testid="storage-failure-banner"
          style="margin:0 12px;align-items:center;justify-content:space-between;flex-wrap:wrap;"
        >
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="sp-alert-icon" aria-hidden="true">!</span>
            <span>{storageRecoveryMessage}</span>
          </div>
          <button type="button" onClick={() => void handleExportSave()}>
            Export Save
          </button>
        </div>
      )}

      {/* U-P2-5: Visible non-blocking status/toast banner (announcements consolidated in aria-live-region) */}
      {statusToast !== null && (
        <div
          class={`sp-toast sp-toast-${statusToast.tone}`}
          role="region"
          aria-label={statusToast.tone === "error" ? "Error notification" : "Status notification"}
          data-testid="status-toast"
          data-tone={statusToast.tone}
        >
          <span class="sp-toast-message">{statusToast.message}</span>
          <button
            type="button"
            class="sp-toast-dismiss"
            aria-label="Dismiss notification"
            onClick={() => setStatusToast(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* 64px Bottom Action Bar */}
      <footer
        ref={actionBarRef}
        tabIndex={-1}
        class="sp-action-bar"
        aria-label="Action bar"
      >
        <div class="sp-action-summary" data-testid="action-bar-summary">
          {observed.phase === "game_over" ? (
            (() => {
              const outcome = resolveTerminalOutcome(
                observed,
                catalog,
                liveVictoryPreview,
                vpInfo,
              );
              return (
                <div data-testid="terminal-outcome" style="display:flex;flex-direction:column;gap:2px;">
                  <strong>{outcome.headline}</strong>
                  <span class="sp-muted">
                    {`${outcome.reason} · Final Insurgent VP: ${outcome.finalVp}/${outcome.vpThreshold}`}
                  </span>
                </div>
              );
            })()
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
              onClick={() => setPlayback((prev) => skipAllPlaybackBeats(prev, catalogRef.current))}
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
        onSubmitAction={handleSubmitAction}
        onClose={handleCloseDrawer}
        returnFocusEl={openDrawerTriggerRef.current}
        fallbackFocusEl={actionBarRef.current}
        rejectionMessage={drawerRejectionMessage}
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
        fallbackFocusEl={actionBarRef.current}
      />
    </div>
  );
}
