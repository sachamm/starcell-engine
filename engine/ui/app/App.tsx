import { readPreferences, rebind, writePreferences } from "./preferences.js";
import { debriefReason } from "../view-model/debrief.js";
import { Objectives } from "./components/Objectives.js";
import { TurnSequence } from "./components/TurnSequence.js";
import { MoveTargets, uniqueMoves, type MoveTarget } from "./components/MoveTargets.js";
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
  assignTokenToEnviron,
  autoDeployForces,
  buildDeploymentCommitState,
  clearDeploymentDraft,
  createInitialDeploymentDraft,
  evaluateDeploymentEnvirons,
  extractDeploymentRoster,
  isInteractiveDeploymentPrompt,
  resetDeploymentDraft,
  unassignToken,
  undoDeploymentStep,
  type DeploymentDraftState,
  type DeploymentTokenRef,
} from "../view-model/deployment.js";
import {
  deploymentLocations,
  findLegalPassAction,
  isTriggerSuppressedForTurn,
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
import {
  formatUndoBlockedTooltip,
} from "../view-model/rules-glossary.js";
import {
  AUTOSAVE_SLOT_ID,
  deleteSaveSlot,
  listSaveSlotMetadata,
  loadGameFromSlot,
  saveGameToSlot,
  type SaveSlotMetadata,
} from "../view-model/save-slots.js";
import { resolveSafeThemeTokens } from "../view-model/theme-runtime.js";
import {
  createInitialTutorialState,
  stepTutorialChapter,
  followTutorial,
  syncTutorialToPrompt,
  TUTORIAL_CHAPTERS,
  type TutorialState,
} from "../view-model/tutorial.js";
import { uiAudio, type AudioPrefs } from "./audio.js";
import { Artwork, castPortraits } from "./components/Artwork.js";
import "../styles/edition.css";
import {
  BUNDLED_CAMPAIGN_ASSET_MAP,
  BUNDLED_CAMPAIGN_THEME_TOKENS,
  BUNDLED_IS_PRODUCT_CAMPAIGN,
  BUNDLED_SCENARIO_OPTIONS,
  BUNDLED_SCENARIO_SUMMARIES,
  loadBundledCampaignPack,
} from "./campaign-bundle.js";
import type {
  AppStaticMetadata,
  DemoPresetId,
  SeatClientFactory,
  SeatSession,
  SessionMode,
  StarSystemRulesetOverrides,
  UiAiDifficulty,
  UiAiPersonality,
} from "./client-factory.js";
import { createFixtureLocalPersistence } from "./fixture-client.js";
import { ConfirmDialog } from "./components/ConfirmDialog.js";
import { ResolutionCard, findLatestDramaticBeat } from "./components/CombatStage.js";
import { requiresLanding, orderGuide } from "../view-model/order-guide.js";
import { DecisionDrawer } from "./components/DecisionDrawer.js";
import { DeploymentPanel } from "./components/DeploymentPanel.js";
import { HelpDialog, type ShortcutMap } from "./components/HelpDialog.js";
import { HomeScreen } from "./components/HomeScreen.js";
import { ListViewTable } from "./components/ListViewTable.js";
import { PostMatchModal } from "./components/PostMatchModal.js";
import { RightPanel, type RightPanelTab } from "./components/RightPanel.js";
import { RulesCodexModal, type CodexTab } from "./components/RulesCodexModal.js";
import { ScenarioBriefingModal } from "./components/ScenarioBriefingModal.js";
import { ScenarioSetupModal, type ScenarioSetupConfig } from "./components/ScenarioSetupModal.js";
import { SaveSlotsModal } from "./components/SaveSlotsModal.js";
import { SettingsModal } from "./components/SettingsModal.js";
import { StarSystemMap } from "./components/StarSystemMap.js";
import { Tooltip } from "./components/Tooltip.js";
import { TutorialOverlay } from "./components/TutorialOverlay.js";
import {
  getDesktopBridge,
  getSafeLocalStorage,
  hydrateDesktopSavesIntoStorage,
  refreshDesktopSlotIntoStorage,
  syncDesktopSlotDelete,
  syncDesktopSlotWrite,
} from "./storage.js";

export interface AppProps {
  readonly clientFactory: SeatClientFactory;
  readonly staticMeta?: AppStaticMetadata;
}

const VALID_PRESETS: readonly DemoPresetId[] = [
  "u1_orbital",
  "u2_movement_privacy",
  "u3_search_combat_items",
  "u4_rebellion_missions",
  "u5_full_loop",
];

const DEFAULT_SOLO_SEED = "starcell-solo-seed-1";
const TUTORIAL_DONE_KEY = "starcell_tutorial_completed_v1";

function parseAiDifficulty(val: string | undefined): UiAiDifficulty {
  return val === "novice" || val === "standard" || val === "veteran" || val === "expert"
    ? val
    : "standard";
}

function parseInitialParams(): {
  readonly startAtHome: boolean;
  readonly showDevChrome: boolean;
  readonly mode: SessionMode;
  readonly presetId: DemoPresetId;
  readonly role: Role;
  readonly scenarioId: string;
  readonly seed: string;
  readonly difficulty: UiAiDifficulty;
  readonly fixtureKind: DecisionKind | undefined;
  readonly startTutorial: boolean;
} {
  const rankedPlayable = [...BUNDLED_SCENARIO_SUMMARIES]
    .filter((s) => s.playable)
    .sort(
      (a, b) =>
        Number(Boolean(b.recommendedTutorial)) - Number(Boolean(a.recommendedTutorial)) ||
        a.turnLimit - b.turnLimit ||
        a.id.localeCompare(b.id),
    );
  const defaultScenario = rankedPlayable[0]?.id ?? BUNDLED_SCENARIO_OPTIONS[0]?.id ?? "";
  if (typeof window === "undefined") {
    return {
      startAtHome: BUNDLED_IS_PRODUCT_CAMPAIGN,
      showDevChrome: !BUNDLED_IS_PRODUCT_CAMPAIGN,
      mode: "live",
      presetId: "u1_orbital",
      role: "insurgent",
      scenarioId: defaultScenario,
      seed: DEFAULT_SOLO_SEED,
      difficulty: "standard",
      fixtureKind: undefined,
      startTutorial: false,
    };
  }
  const params = new URLSearchParams(window.location.search);
  const rawMode = params.get("mode");
  const rawScreen = params.get("screen");
  const rawPreset = params.get("preset") as DemoPresetId | null;
  const presetId: DemoPresetId =
    rawPreset !== null && VALID_PRESETS.includes(rawPreset) ? rawPreset : "u1_orbital";
  const rawRole = params.get("role");
  const role: Role = rawRole === "hegemony" ? "hegemony" : "insurgent";
  const scenarioId = params.get("scenario") ?? defaultScenario;
  const seed = params.get("seed") ?? DEFAULT_SOLO_SEED;
  const rawDiff = params.get("difficulty");
  const difficulty: UiAiDifficulty =
    rawDiff === "novice" || rawDiff === "standard" || rawDiff === "veteran" || rawDiff === "expert"
      ? rawDiff
      : "standard";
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

  const hasExplicitGameQuery =
    params.has("mode") ||
    params.has("preset") ||
    params.has("fixture") ||
    params.has("autostart");

  const startAtHome =
    rawScreen === "home" || (BUNDLED_IS_PRODUCT_CAMPAIGN && !hasExplicitGameQuery);
  const showDevChrome = !BUNDLED_IS_PRODUCT_CAMPAIGN || params.has("dev") || mode === "fixtures";
  const startTutorial = params.get("tutorial") === "1";

  return {
    startAtHome,
    showDevChrome,
    mode,
    presetId,
    role,
    scenarioId,
    seed,
    difficulty,
    fixtureKind,
    startTutorial,
  };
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

export function App({ clientFactory, staticMeta }: AppProps) {
  const initial = useMemo(() => parseInitialParams(), []);
  const campaign = useMemo(() => loadBundledCampaignPack(), []);
  const assetMap = BUNDLED_CAMPAIGN_ASSET_MAP;
  const preferences = useMemo(readPreferences, []);
  const [illustrated, setIllustrated] = useState(preferences.illustrated);
  const [objectivesOpen, setObjectivesOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const vpButton = useRef<HTMLButtonElement | null>(null);
  const cast = useMemo(() => illustrated ? castPortraits(campaign, assetMap) : null,
    [campaign, assetMap, illustrated]);
  const referenceTables = staticMeta?.referenceTables ?? [];
  const variantCatalog = staticMeta?.variantCatalog ?? [];
  const desktopBridge = useMemo(() => getDesktopBridge(), []);

  const [screen, setScreen] = useState<"home" | "game">(initial.startAtHome ? "home" : "game");
  const [sessionMode, setSessionMode] = useState<SessionMode>(initial.mode);
  const [presetId, setPresetId] = useState<DemoPresetId>(initial.presetId);
  const [seatRole, setSeatRole] = useState<Role>(initial.role);
  const [scenarioId, setScenarioId] = useState<string>(initial.scenarioId);
  const [seed, setSeed] = useState<string>(initial.seed);
  const [aiDifficulty, setAiDifficulty] = useState<UiAiDifficulty>(initial.difficulty);
  const [aiPersonality, setAiPersonality] = useState<UiAiPersonality>("balanced");
  const [rulesetOverrides, setRulesetOverrides] = useState<StarSystemRulesetOverrides>({});
  const [fixtureKind, setFixtureKind] = useState<DecisionKind | undefined>(initial.fixtureKind);
  const [sessionNonce, setSessionNonce] = useState<number>(0);

  const [session, setSession] = useState<SeatSession<Role> | null>(null);
  const [catalog, setCatalog] = useState<PublicCatalog | null>(null);
  const [playback, setPlayback] = useState<PlaybackState>(() => createPlaybackState(preferences.speed));
  const [playbackPaused, setPlaybackPaused] = useState<boolean>(false);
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
  const panelTrigger = useRef<HTMLElement | SVGElement | null>(null);
  const panelButton = useRef<HTMLButtonElement>(null);
  function inspectLocation(planetId: string, environId: string) {
    uiAudio.play("select");
    setSelectedPlanetId(planetId);
    setSelectedEnvironId(environId);
    if (drawerOpen && canDock) {
      const destination = moveTargets.get(environId)?.selected;
      if (destination) {
        destination.choose();
        return;
      }
      setDrawerOpen(false);
    }
    setRightTab("inspect");
    if (window.matchMedia("(max-width: 1279px)").matches) {
      const trigger = document.activeElement;
      panelTrigger.current = trigger instanceof HTMLElement || trigger instanceof SVGElement ? trigger : null;
      setRightPanelOpenMobile(true);
    }
  }
  useLayoutEffect(() => {
    if (!rightPanelOpenMobile) return;
    const desktop = window.matchMedia("(min-width: 1280px)");
    const onResize = () => { if (desktop.matches) setRightPanelOpenMobile(false); };
    desktop.addEventListener("change", onResize);
    return () => desktop.removeEventListener("change", onResize);
  }, [rightPanelOpenMobile]);

  const [selectedPlanetId, setSelectedPlanetId] = useState<string>("");
  const [selectedEnvironId, setSelectedEnvironId] = useState<string>("");

  const [wide, setWide] = useState(() => window.matchMedia("(min-width: 1024px)").matches);
  useEffect(() => {
    const media = window.matchMedia("(min-width: 1024px)");
    const resize = () => setWide(media.matches);
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, []);
  const canDock = wide && sessionMode === "live";
  const [moveOptions, setMoveOptions] = useState<readonly MoveTarget[]>([]);
  const moveTargets = useMemo(() => uniqueMoves(moveOptions.map(option => ({
    ...option,
    choose: () => {
      setSelectedEnvironId(option.environId);
      const world = catalog?.systems.flatMap(s => s.planets).find(p =>
        p.environs.some(env => env.id === option.environId));
      if (world) setSelectedPlanetId(world.id);
      option.choose();
    },
  }))), [moveOptions, catalog]);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [helpOpen, setHelpOpen] = useState<boolean>(false);
  const [setupOpen, setSetupOpen] = useState<boolean>(false);
  const [setupDraft, setSetupDraft] = useState<ScenarioSetupConfig | null>(null);
  const [pendingBriefingConfig, setPendingBriefingConfig] = useState<ScenarioSetupConfig | null>(null);
  const [briefingFromSetup, setBriefingFromSetup] = useState<boolean>(false);
  const [lastSeenLogLen, setLastSeenLogLen] = useState<number>(0);
  const [lastPlayerBeatIdx, setLastPlayerBeatIdx] = useState<number>(0);
  const [recapDismissedAt, setRecapDismissedAt] = useState<number>(-1);
  const [codexOpen, setCodexOpen] = useState<boolean>(false);
  const [codexInitialTab, setCodexInitialTab] = useState<CodexTab>("rules");
  const [savesOpen, setSavesOpen] = useState<boolean>(false);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [confirmConcedeOpen, setConfirmConcedeOpen] = useState<boolean>(false);
  const [debriefDismissed, setDebriefDismissed] = useState<boolean>(false);

  const [saveSlots, setSaveSlots] = useState<readonly SaveSlotMetadata[]>(() =>
    listSaveSlotMetadata(getSafeLocalStorage()),
  );
  const [tutorial, setTutorial] = useState<TutorialState>(() =>
    createInitialTutorialState(initial.startTutorial),
  );
  const [tutorialCompletedEver, setTutorialCompletedEver] = useState<boolean>(() => {
    try {
      return getSafeLocalStorage()?.getItem(TUTORIAL_DONE_KEY) === "1";
    } catch {
      return false;
    }
  });
  useEffect(() => uiAudio.listenForPlayback(), []);
  const [audioPrefs, setAudioPrefs] = useState<AudioPrefs>(() => uiAudio.getPrefs());
  const [tooltipsEnabled, setTooltipsEnabled] = useState(preferences.tooltips);

  const [suppressedItemTriggers, setSuppressedItemTriggers] = useState<SuppressedTriggerMap>({});
  const [deploymentDraft, setDeploymentDraft] = useState<DeploymentDraftState | null>(null);
  const [deploymentSubmitting, setDeploymentSubmitting] = useState<boolean>(false);
  const [deploymentEpoch, setDeploymentEpoch] = useState<number>(0);
  const [aiStatus, setAiStatus] = useState<{
    readonly state: "idle" | "running" | "failed";
    readonly message: string | null;
    readonly failures: number;
  }>({ state: "idle", message: null, failures: 0 });
  const [storageRecoveryMessage, setStorageRecoveryMessage] = useState<string | null>(null);

  const [shortcutsEnabled, setShortcutsEnabled] = useState(preferences.shortcutsEnabled);
  const [shortcuts, setShortcuts] = useState<ShortcutMap>(preferences.shortcuts);
  useEffect(() => {
    writePreferences({ speed: playback.speed, tooltips: tooltipsEnabled, shortcutsEnabled, shortcuts, illustrated });
  }, [playback.speed, tooltipsEnabled, shortcutsEnabled, shortcuts, illustrated]);
  useEffect(() => {
    setObjectivesOpen(false);
    setMoreOpen(false);
  }, [sessionNonce, screen]);

  const openDrawerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const openHelpTriggerRef = useRef<HTMLButtonElement | null>(null);
  const actionBarRef = useRef<HTMLElement | null>(null);
  const importFileInputRef = useRef<HTMLInputElement | null>(null);
  const catalogRef = useRef<PublicCatalog | null>(null);
  catalogRef.current = catalog;
  const lastAutoSuppressedPromptIdRef = useRef<string | null>(null);
  const suppressedEditedPromptIdRef = useRef<string | null>(null);
  const prevPhaseRef = useRef<string>("");
  const pendingLoadSlotIdRef = useRef<string | null>(null);
  const submittingRef = useRef<boolean>(false);
  const modalOpenRef = useRef<boolean>(false);
  modalOpenRef.current =
    (drawerOpen && !canDock) ||
    helpOpen ||
    setupOpen ||
    pendingBriefingConfig !== null ||
    codexOpen ||
    savesOpen ||
    settingsOpen ||
    confirmConcedeOpen;

  // Apply campaign Survey-Plate theme tokens safely (WCAG contrast guard)
  useEffect(() => {
    if (typeof document === "undefined" || BUNDLED_CAMPAIGN_THEME_TOKENS === null) {
      return;
    }
    const safe = resolveSafeThemeTokens(BUNDLED_CAMPAIGN_THEME_TOKENS);
    for (const [key, val] of Object.entries(safe.cssVars)) {
      document.documentElement.style.setProperty(key, val);
    }
    document.title = `${campaign.manifest.name} — Star System Tactical Survey`;
  }, [campaign.manifest.name]);

  const notifyUserStatus = useCallback(
    (message: string, tone: "info" | "error" = "info", showVisibleToast = true) => {
      setStatusMessage(message);
      if (showVisibleToast) {
        setStatusToast({ message, tone });
      }
    },
    [],
  );

  // Hydrate desktop filesystem saves (Electron Steam Auto-Cloud) on startup
  useEffect(() => {
    const storage = getSafeLocalStorage();
    void hydrateDesktopSavesIntoStorage(storage).then((hydrated) => {
      if (hydrated) {
        setSaveSlots(listSaveSlotMetadata(storage));
      }
    });
  }, []);

  // Auto-dismiss non-error toasts cleanly after 6s
  useEffect(() => {
    if (statusToast === null || statusToast.tone === "error") return;
    const t = window.setTimeout(() => setStatusToast(null), 6000);
    return () => window.clearTimeout(t);
  }, [statusToast]);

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

  // Bind strictly to a single SeatClient<R> session whenever in active game screen
  useEffect(() => {
    sessionReadyRef.current = false;
    lastDeployKeyRef.current = null;
    setDeploymentDraft(null);
    setDeploymentSubmitting(false);
    if (screen === "home") {
      return;
    }
    const created = clientFactory({
      mode: sessionMode,
      role: seatRole,
      scenarioId,
      seed,
      presetId,
      aiDifficulty,
      aiPersonality,
      rulesetOverrides,
      ...(fixtureKind !== undefined ? { fixtureKind } : {}),
    });
    setSession(created);
    setDrawerOpen(false);
    setDebriefDismissed(false);
    setPlaybackPaused(false);
    setStatusMessage("");
    setStatusToast(null);
    setDrawerRejectionMessage(null);
    setInitError(null);
    setStorageRecoveryMessage(null);
    setSuppressedItemTriggers({});
    setAiStatus({ state: "idle", message: null, failures: 0 });
    lastAutoSuppressedPromptIdRef.current = null;
    suppressedEditedPromptIdRef.current = null;
    prevPhaseRef.current = "";

    let cancelled = false;
    const pendingSlotId = pendingLoadSlotIdRef.current;
    pendingLoadSlotIdRef.current = null;

    void (async () => {
      try {
        let restoredTurn: number | null = null;
        let loadError: string | null = null;
        if (pendingSlotId !== null) {
          const persistence =
            created.localPersistence ??
            (created.storage !== null ? createFixtureLocalPersistence(created.storage) : null);
          if (persistence !== null) {
            const storage = getSafeLocalStorage();
            await refreshDesktopSlotIntoStorage(pendingSlotId, storage);
            const loadRes = await loadGameFromSlot({
              persistence,
              storage,
              slotId: pendingSlotId,
            });
            if (cancelled) return;
            if (!loadRes.ok) {
              loadError = loadRes.message;
            }
          }
        }
        const roleView = await created.client.getView();
        if (cancelled) return;
        catalogRef.current = roleView.catalog;
        setCatalog(roleView.catalog);
        setPlayback((prev) =>
          createPlaybackState(prev.speed, roleView.observed, roleView.view),
        );
        sessionReadyRef.current = true;
        setDeploymentEpoch((n) => n + 1);
        const firstPlanet = roleView.observed.planets?.[0];
        const firstEnviron = firstPlanet?.environs[0];
        if (firstPlanet !== undefined) {
          setSelectedPlanetId(firstPlanet.id);
        }
        if (firstEnviron !== undefined) {
          setSelectedEnvironId(firstEnviron.id);
        }
        const existingEvents = await created.client.getEvents(0);
        if (cancelled) return;
        setSeededEvents(existingEvents);
        if (pendingSlotId !== null && loadError === null) {
          restoredTurn = roleView.observed.turn;
        }
        if (loadError !== null) {
          notifyUserStatus(loadError, "error", true);
        } else if (restoredTurn !== null) {
          notifyUserStatus(`Loaded snapshot (Turn ${restoredTurn}).`, "info", true);
        }
      } catch {
        if (!cancelled) {
          const msg = "Failed to initialize bound seat view.";
          setInitError(msg);
          notifyUserStatus(msg, "error", true);
        }
      }
    })();

    const unsubscribe = created.client.subscribe((update) => {
      setPlayback((prev) => enqueueViewUpdate(prev, update, catalogRef.current));
      for (const beat of update.beats) {
        if (beat.kind.includes("rebellion")) uiAudio.play("rebellion");
        else if (beat.kind.includes("resolved") || beat.kind.includes("rolled")) uiAudio.play("roll");
      }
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
  }, [
    clientFactory,
    screen,
    sessionMode,
    seatRole,
    scenarioId,
    seed,
    presetId,
    aiDifficulty,
    aiPersonality,
    rulesetOverrides,
    fixtureKind,
    initAttempt,
    sessionNonce,
    notifyUserStatus,
  ]);

  // Step through queued PresentationBeats according to playback speed & pause toggle
  useEffect(() => {
    if (playbackPaused || playback.queue.length === 0) {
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
  }, [playbackPaused, playback.queue.length, playback.speed, playback.applied.length]);

  const observed = playback.displayedObserved;
  useEffect(() => {
    if (observed?.phase !== "game_over" || !session) return;
    let current = true;
    void session.client.getEvents(0).then(events => {
      if (current) setSeededEvents(events);
    }).catch(() => { /* The applied playback log remains available offline. */ });
    return () => { current = false; };
  }, [session, observed?.phase, deploymentEpoch]);
  useEffect(() => {
    uiAudio.setScene(screen === "game" ? observed?.phase : undefined);
  }, [screen, observed?.phase]);
  const activePrompt = observed?.visiblePrompts?.[0] ?? null;
  const activePresentation =
    activePrompt !== null ? getDecisionPresentation(activePrompt.kind) : null;
  const activeCopy = activePrompt !== null ? getDecisionCopy(activePrompt.kind) : null;

  const deploymentRoster = useMemo(
    () =>
      isInteractiveDeploymentPrompt(activePrompt) && observed !== null && catalog !== null
        ? extractDeploymentRoster(observed, activePrompt, catalog)
        : null,
    [activePrompt, observed, catalog],
  );

  const lastDeployKeyRef = useRef<string | null>(null);
  const sessionReadyRef = useRef<boolean>(false);
  useEffect(() => {
    if (!sessionReadyRef.current) {
      return;
    }
    if (deploymentRoster !== null && activePrompt !== null && observed !== null) {
      const nextKey = `${deploymentEpoch}::${observed.scenarioId}::${observed.viewerRole}::${activePrompt.promptId}`;
      if (lastDeployKeyRef.current !== nextKey) {
        lastDeployKeyRef.current = nextKey;
        setDeploymentDraft(
          createInitialDeploymentDraft(deploymentRoster, catalog ?? undefined, observed),
        );
        setDeploymentSubmitting(false);
        setRightTab("deploy");
      }
      return;
    }
    if (lastDeployKeyRef.current !== null) {
      lastDeployKeyRef.current = null;
      setDeploymentDraft(null);
      setDeploymentSubmitting(false);
      setRightPanelOpenMobile(false);
      setRightTab((prev) => (prev === "deploy" ? "inspect" : prev));
    }
  }, [deploymentEpoch, deploymentRoster, activePrompt?.promptId, observed, catalog]);

  const deploymentEval = useMemo(
    () =>
      deploymentRoster !== null &&
      deploymentDraft !== null &&
      observed !== null &&
      catalog !== null
        ? evaluateDeploymentEnvirons(observed, catalog, deploymentRoster, deploymentDraft)
        : null,
    [deploymentRoster, deploymentDraft, observed, catalog],
  );

  const deploymentCommitState = useMemo(
    () =>
      deploymentRoster !== null &&
      deploymentDraft !== null &&
      observed !== null &&
      catalog !== null
        ? buildDeploymentCommitState(deploymentRoster, deploymentDraft, observed, catalog)
        : null,
    [deploymentRoster, deploymentDraft, observed, catalog],
  );

  const selectedDeployLabel = useMemo(() => {
    if (deploymentRoster === null || deploymentDraft === null || deploymentDraft.selectedToken === null) {
      return null;
    }
    const tok = deploymentDraft.selectedToken;
    if (tok.kind === "unit") {
      return deploymentRoster.units.find((u) => u.unitId === tok.id)?.name ?? tok.id;
    }
    return deploymentRoster.operatives.find((o) => o.operativeId === tok.id)?.name ?? tok.id;
  }, [deploymentRoster, deploymentDraft]);

  // Audio cue on phase change & terminal outcome
  useEffect(() => {
    if (observed === null) return;
    if (prevPhaseRef.current.length > 0 && prevPhaseRef.current !== observed.phase) {
      if (observed.phase === "game_over" && catalog !== null) {
        const outcome = resolveTerminalOutcome(observed, catalog, null, computeInsurgentVp(observed, catalog));
        uiAudio.play(outcome.winner === observed.viewerRole ? "victory" : "defeat");
      } else if (observed.phase !== "game_over") {
        uiAudio.play("phase");
      }
    }
    prevPhaseRef.current = observed.phase;
  }, [observed?.phase, observed?.viewerRole, catalog, observed]);

  // Auto-follow Guided Tutorial chapters when active prompt arrives
  useEffect(() => {
    if (!observed || screen !== "game") return;
    setTutorial(prev => followTutorial(prev, activePrompt?.kind ?? null, observed.turn,
      observed.phase === "game_over", playback.applied));
  }, [activePrompt?.promptId, activePrompt?.kind, observed?.turn, observed?.phase, screen]);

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
    () => (activeLegal !== null && !requiresLanding(activePrompt) ? findLegalPassAction(activeLegal) : null),
    [activeLegal, activePrompt],
  );

  const autosaveMetadata = useMemo(
    () => saveSlots.find((s) => s.slotId === AUTOSAVE_SLOT_ID) ?? null,
    [saveSlots],
  );

  const performAutosave = useCallback(
    async (postSubmitObserved: NonNullable<PlaybackState["latestObserved"]>) => {
      if (
        !BUNDLED_IS_PRODUCT_CAMPAIGN ||
        sessionMode !== "live" ||
        effectivePersistence === null ||
        catalogRef.current === null ||
        postSubmitObserved.phase === "game_over"
      ) {
        return;
      }
      const storage = getSafeLocalStorage();
      if (storage === null) return;
      const cat = catalogRef.current;
      const meta: SaveSlotMetadata = {
        slotId: AUTOSAVE_SLOT_ID,
        label: "Autosave",
        campaignId: cat.manifest.id,
        scenarioId: cat.scenarioId,
        scenarioName: cat.scenarioName,
        role: postSubmitObserved.viewerRole,
        turn: postSubmitObserved.turn,
        turnLimit: cat.turnLimit,
        difficulty: aiDifficulty,
        aiPersonality,
        rulesetOverrides: { ...rulesetOverrides },
        savedAtIso: new Date().toISOString(),
      };
      const res = await saveGameToSlot({ persistence: effectivePersistence, storage, metadata: meta });
      if (res.ok) {
        setSaveSlots(listSaveSlotMetadata(storage));
        void syncDesktopSlotWrite(AUTOSAVE_SLOT_ID, storage);
      }
    },
    [sessionMode, effectivePersistence, aiDifficulty, aiPersonality, rulesetOverrides],
  );

  const handleSubmitAction = useCallback(
    async (action: GameAction): Promise<boolean> => {
      if (
        submittingRef.current ||
        session === null ||
        activePrompt === null ||
        playback.latestView === null
      ) {
        return false;
      }
      submittingRef.current = true;
      try {
        const result = await session.client.submit({
          expectedView: playback.latestView as ViewVersion<Role>,
          promptId: activePrompt.promptId,
          action,
        });
        setSubmitSeq((n) => n + 1);
        if (!result.ok) {
          uiAudio.play("alert");
          const msg = `Submission rejected (${result.code}): ${result.message}`;
          setLastSubmittedKind("");
          setDrawerRejectionMessage(msg);
          notifyUserStatus(msg, "error", true);
          return false;
        }
        uiAudio.play("confirm");
        setLastPlayerBeatIdx(playback.applied.length);
        setDrawerOpen(false);
        setDrawerRejectionMessage(null);
        setLastSubmittedKind(action.kind);
        if (action.kind === "rebellion.purchase" && catalogRef.current && playback.displayedObserved) {
          const lines = orderGuide(activePrompt, playback.displayedObserved, catalogRef.current, action.payload);
          notifyUserStatus([lines[0] ?? "Rebellion", lines[2] ?? "Purchase confirmed"].join(" · "));
        } else {
          setStatusMessage(`Submitted ${action.kind}.`);
        }
        setStatusToast((prev) => (prev?.tone === "error" ? null : prev));
        if ("awaitingPeer" in result) return true;
        void performAutosave(result.observed);
        return true;
      } finally {
        submittingRef.current = false;
      }
    },
    [session, activePrompt, playback.latestView, playback.displayedObserved, playback.applied.length, notifyUserStatus, performAutosave],
  );

  const handleUndo = useCallback(async () => {
    if (session === null || playback.latestView === null) {
      return;
    }
    const result = await session.client.undo(playback.latestView as ViewVersion<Role>);
    if (!result.ok) {
      uiAudio.play("alert");
      notifyUserStatus(`Undo unavailable (${result.code}): ${result.message}`, "error", true);
    } else {
      uiAudio.play("select");
      notifyUserStatus("Undid last reversible step.", "info", true);
    }
  }, [session, playback.latestView, notifyUserStatus]);

  useEffect(() => {
    if (observed === null) return;
    setSuppressedItemTriggers((prev) => pruneSuppressedTriggersForTurn(prev, observed.turn));
  }, [observed?.turn]);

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
        anchor.download = `${campaign.manifest.id}-${scenarioId}-${seatRole}.scsave`;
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
  }, [effectivePersistence, campaign.manifest.id, scenarioId, seatRole, notifyUserStatus]);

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
      if (session === null) return;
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
      lastDeployKeyRef.current = null;
      setDeploymentDraft(null);
      setDeploymentSubmitting(false);
      setDeploymentEpoch((n) => n + 1);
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

  const handleSaveToSlot = useCallback(
    async (slotId: string, label: string) => {
      if (effectivePersistence === null || catalog === null || observed === null) {
        return;
      }
      const storage = getSafeLocalStorage();
      const meta: SaveSlotMetadata = {
        slotId,
        label,
        campaignId: catalog.manifest.id,
        scenarioId: catalog.scenarioId,
        scenarioName: catalog.scenarioName,
        role: observed.viewerRole,
        turn: observed.turn,
        turnLimit: catalog.turnLimit,
        difficulty: aiDifficulty,
        aiPersonality,
        rulesetOverrides: { ...rulesetOverrides },
        savedAtIso: new Date().toISOString(),
      };
      const res = await saveGameToSlot({ persistence: effectivePersistence, storage, metadata: meta });
      if (!res.ok) {
        notifyUserStatus(res.message, "error", true);
        setStorageRecoveryMessage(res.offerExport ? res.message : null);
        return;
      }
      setSaveSlots(listSaveSlotMetadata(storage));
      void syncDesktopSlotWrite(slotId, storage);
      notifyUserStatus(`Saved to ${label}.`, "info", true);
    },
    [effectivePersistence, catalog, observed, aiDifficulty, aiPersonality, rulesetOverrides, notifyUserStatus],
  );

  const handleLoadFromSlot = useCallback(
    async (slotId: string) => {
      const storage = getSafeLocalStorage();
      const meta = listSaveSlotMetadata(storage).find((m) => m.slotId === slotId);
      setSavesOpen(false);
      const savedDifficulty = parseAiDifficulty(meta?.difficulty);
      const savedPersonality = (meta?.aiPersonality ?? "balanced") as UiAiPersonality;
      const savedOverrides = (meta?.rulesetOverrides as StarSystemRulesetOverrides | undefined) ?? {};
      const overridesChanged =
        meta !== undefined &&
        JSON.stringify(savedOverrides) !== JSON.stringify(rulesetOverrides);
      if (
        screen === "home" ||
        (meta !== undefined &&
          (meta.scenarioId !== scenarioId ||
            meta.role !== seatRole ||
            savedDifficulty !== aiDifficulty ||
            savedPersonality !== aiPersonality ||
            overridesChanged))
      ) {
        pendingLoadSlotIdRef.current = slotId;
        if (meta !== undefined) {
          setScenarioId(meta.scenarioId);
          setSeatRole(meta.role);
          setAiDifficulty(savedDifficulty);
          setAiPersonality(savedPersonality);
          setRulesetOverrides(savedOverrides);
        }
        setSessionMode("live");
        setScreen("game");
        setSessionNonce((n) => n + 1);
        return;
      }
      if (effectivePersistence === null) return;
      await refreshDesktopSlotIntoStorage(slotId, storage);
      const res = await loadGameFromSlot({ persistence: effectivePersistence, storage, slotId });
      if (!res.ok) {
        notifyUserStatus(res.message, "error", true);
        return;
      }
      try {
        await refreshAfterRestore("Loaded");
      } catch {
        notifyUserStatus("Loaded snapshot, but failed to refresh view.", "error", true);
      }
    },
    [
      screen,
      scenarioId,
      seatRole,
      aiDifficulty,
      aiPersonality,
      rulesetOverrides,
      effectivePersistence,
      refreshAfterRestore,
      notifyUserStatus,
    ],
  );

  const handleDeleteSlot = useCallback((slotId: string) => {
    const storage = getSafeLocalStorage();
    setSaveSlots(deleteSaveSlot(storage, slotId));
    void syncDesktopSlotDelete(slotId, storage);
  }, []);

  const launchMatch = useCallback((cfg: ScenarioSetupConfig, enableTutorial: boolean) => {
    uiAudio.play("confirm");
    setScenarioId(cfg.scenarioId);
    setSeatRole(cfg.role);
    setAiDifficulty(cfg.aiDifficulty);
    setAiPersonality(cfg.aiPersonality);
    setRulesetOverrides(cfg.rulesetOverrides);
    setSeed(cfg.seed.length > 0 ? cfg.seed : `${campaign.manifest.id}-${Date.now().toString(36)}`);
    setSessionMode("live");
    setFixtureKind(undefined);
    setTutorial(createInitialTutorialState(enableTutorial));
    setSetupOpen(false);
    setPendingBriefingConfig(null);
    setDebriefDismissed(false);
    setSessionNonce((n) => n + 1);
    setScreen("game");
  }, [campaign.manifest.id]);

  const handleStartTutorial = useCallback(() => {
    const tutorialScenario =
      BUNDLED_SCENARIO_SUMMARIES.find((s) => s.playable && s.recommendedTutorial) ??
      BUNDLED_SCENARIO_SUMMARIES.find((s) => s.playable);
    if (!tutorialScenario) return;
    setBriefingFromSetup(false);
    setPendingBriefingConfig({
      scenarioId: tutorialScenario.id,
      role: campaign.manifest.defaultPlayerRole,
      aiDifficulty: "novice",
      aiPersonality: "balanced",
      seed: `${campaign.manifest.id}-tutorial-1`,
      tutorialEnabled: true,
      rulesetOverrides: {},
    });
  }, [campaign.manifest.defaultPlayerRole, campaign.manifest.id]);

  const handleFinishTutorial = useCallback(() => {
    setTutorial((prev) => ({ ...prev, enabled: false, completed: true }));
    setTutorialCompletedEver(true);
    try {
      getSafeLocalStorage()?.setItem(TUTORIAL_DONE_KEY, "1");
    } catch {
      // Ignore optional persistence errors
    }
  }, []);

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
      if (observed === null) return;
      if (activePrompt !== null) {
        suppressedEditedPromptIdRef.current = activePrompt.promptId;
      }
      setSuppressedItemTriggers((prev) =>
        setTriggerSuppressedForTurn(prev, triggerId, observed.turn, suppressed),
      );
    },
    [observed, activePrompt],
  );

  const handleAssignDeployToken = useCallback(
    (token: DeploymentTokenRef, environId: string) => {
      if (
        deploymentRoster === null ||
        deploymentDraft === null ||
        observed === null ||
        catalog === null
      ) {
        return;
      }
      const result = assignTokenToEnviron(
        deploymentDraft,
        deploymentRoster,
        observed,
        catalog,
        token,
        environId,
      );
      if (!result.accepted) {
        uiAudio.play("alert");
        notifyUserStatus(result.reason ?? "Cannot deploy force there.", "error", true);
        return;
      }
      uiAudio.play("select");
      const target = observed.planets?.find((p) => p.environs.some((e) => e.id === environId));
      if (target) {
        setSelectedPlanetId(target.id);
        setSelectedEnvironId(environId);
      }
      setDeploymentDraft(result.draft);
    },
    [deploymentRoster, deploymentDraft, observed, catalog, notifyUserStatus],
  );

  const handleClickEnvironForDeploy = useCallback(
    (_planetId: string, environId: string) => {
      if (
        deploymentRoster === null ||
        deploymentDraft === null ||
        deploymentDraft.selectedToken === null ||
        deploymentRoster.entersFromSpace
      ) {
        return;
      }
      handleAssignDeployToken(deploymentDraft.selectedToken, environId);
    },
    [deploymentRoster, deploymentDraft, handleAssignDeployToken],
  );

  const handleCommitDeployment = useCallback((reviewPossessions = false) => {
    if (deploymentCommitState?.action === null || deploymentCommitState?.action === undefined) {
      return;
    }
    if (!playback.inputUnlocked || deploymentSubmitting) {
      return;
    }
    setDeploymentSubmitting(true);
    const { action } = deploymentCommitState;
    void handleSubmitAction(reviewPossessions
      ? { ...action, payload: { ...action.payload, reviewPossessions: true } }
      : action).finally(() => {
      setDeploymentSubmitting(false);
    });
  }, [deploymentCommitState, playback.inputUnlocked, deploymentSubmitting, handleSubmitAction]);

  // Open the work area for the next mandatory decision once per prompt.
  // Closing it to consult the board never submits or resets the draft.
  const openedOrder = useRef<string | null>(null);
  useEffect(() => {
    if (screen !== "game" || !activePrompt || !playback.inputUnlocked) return;
    const key = deploymentEpoch + ":" + activePrompt.promptId;
    if (openedOrder.current === key) return;
    if (activePrompt.kind === "setup.assignPossessions" ||
        (!initial.showDevChrome && canDock && activePrompt.kind !== "ops.begin_movement" &&
          !isInteractiveDeploymentPrompt(activePrompt))) {
      openedOrder.current = key;
      setRightPanelOpenMobile(false);
      setDrawerOpen(true);
    }
  }, [screen, activePrompt, playback.inputUnlocked, canDock, deploymentEpoch]);

  useEffect(() => {
    setLastSeenLogLen(0);
    setLastPlayerBeatIdx(0);
    setRecapDismissedAt(-1);
  }, [sessionNonce, screen, deploymentEpoch]);

  useEffect(() => {
    if (rightTab === "log") {
      setLastSeenLogLen(playback.applied.length);
    }
  }, [rightTab, playback.applied.length]);

  // A quick deployment builds a different action. Once placements exist,
  // always return to the staging tray to review and commit that exact draft.
  const hasPlacements = deploymentRoster !== null && deploymentDraft !== null &&
    (Object.keys(deploymentDraft.unitAssignments).length > 0 ||
      Object.keys(deploymentDraft.operativeAssignments).length > 0);
  function reviewOrders() {
    if (!hasPlacements && (initial.showDevChrome || !deploymentRoster)) {
      setDrawerOpen(true);
      return;
    }
    setRightTab("deploy");
    if (window.matchMedia("(max-width: 1279px)").matches) {
      panelTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setRightPanelOpenMobile(true);
    } else {
      document.getElementById("inspector-deploy")?.focus();
    }
  }

  const shortcutStateRef = useRef({
    shortcutsEnabled,
    shortcuts,
    drawerOpen,
    canDock,
    helpOpen,
    activePrompt,
    inputUnlocked: playback.inputUnlocked,
    undoAvailable: Boolean(observed?.undoStatus?.available),
    queueLength: playback.queue.length,
    reviewOrders,
    handleUndo,
  });
  shortcutStateRef.current = {
    shortcutsEnabled,
    shortcuts,
    drawerOpen,
    canDock,
    helpOpen,
    activePrompt,
    inputUnlocked: playback.inputUnlocked,
    undoAvailable: Boolean(observed?.undoStatus?.available),
    queueLength: playback.queue.length,
    reviewOrders,
    handleUndo,
  };

  useLayoutEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (screen !== "game") return;
      const st = shortcutStateRef.current;
      if (
        !st.shortcutsEnabled ||
        modalOpenRef.current ||
        (st.drawerOpen && !st.canDock) ||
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
        if (st.drawerOpen && st.canDock) setDrawerOpen(false);
        else st.reviewOrders();
      } else if (key === st.shortcuts.undo && st.undoAvailable) {
        e.preventDefault();
        void st.handleUndo();
      } else if (key === st.shortcuts.skipPlayback && st.queueLength > 0) {
        e.preventDefault();
        setPlayback((prev) => skipAllPlaybackBeats(prev, catalogRef.current));
      } else if (e.key === st.shortcuts.openHelp || key === st.shortcuts.openHelp) {
        e.preventDefault();
        if (BUNDLED_IS_PRODUCT_CAMPAIGN && !initial.showDevChrome) {
          setCodexInitialTab("rules");
          setCodexOpen(true);
        } else {
          setHelpOpen(true);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [screen]);

  useEffect(() => {
    if (activePrompt === null && drawerOpen) {
      setDrawerOpen(false);
    }
  }, [activePrompt, drawerOpen]);

  useEffect(() => {
    if (!playback.inputUnlocked || activePrompt === null || drawerOpen || helpOpen || rightPanelOpenMobile || screen !== "game") {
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
  }, [playback.inputUnlocked, activePrompt?.promptId, drawerOpen, helpOpen, rightPanelOpenMobile, screen]);

  const sharedModals = (
    <>
      <ScenarioSetupModal
        open={setupOpen}
        campaign={campaign}
        scenarios={BUNDLED_SCENARIO_SUMMARIES}
        assetMap={assetMap}
        variantCatalog={variantCatalog}
        initialConfig={setupDraft ?? {
          scenarioId,
          role: seatRole,
          aiDifficulty,
          aiPersonality,
          seed: "",
          tutorialEnabled: tutorial.enabled,
          rulesetOverrides,
        }}
        onLaunch={(cfg) => launchMatch(cfg, cfg.tutorialEnabled)}
        onProceedToBriefing={(cfg) => {
          setSetupOpen(false);
          setSetupDraft(cfg);
          setBriefingFromSetup(true);
          setPendingBriefingConfig(cfg);
        }}
        onClose={() => setSetupOpen(false)}
      />

      <ScenarioBriefingModal
        open={pendingBriefingConfig !== null}
        scenario={
          pendingBriefingConfig !== null
            ? (BUNDLED_SCENARIO_SUMMARIES.find((s) => s.id === pendingBriefingConfig.scenarioId) ?? null)
            : null
        }
        role={pendingBriefingConfig?.role ?? seatRole}
        factionName={
          campaign.factions.factions.find((f) => f.role === (pendingBriefingConfig?.role ?? seatRole))?.name ??
          (pendingBriefingConfig?.role ?? seatRole)
        }
        assetMap={assetMap}
        tutorialEnabled={pendingBriefingConfig?.tutorialEnabled ?? false}
        onDeploy={(withTutorial) => {
          if (pendingBriefingConfig === null) return;
          launchMatch(pendingBriefingConfig, withTutorial);
        }}
        onClose={() => {
          setPendingBriefingConfig(null);
          if (briefingFromSetup) {
            setSetupOpen(true);
          }
        }}
      />

      <RulesCodexModal
        open={codexOpen}
        initialTab={codexInitialTab}
        catalog={catalog}
        assetMap={assetMap}
        referenceTables={referenceTables}
        variantCatalog={variantCatalog}
        shortcutsEnabled={shortcutsEnabled}
        shortcuts={shortcuts}
        onToggleShortcutsEnabled={setShortcutsEnabled}
        onUpdateShortcut={(key, val) => setShortcuts(prev => rebind(prev, key, val))}
        onReplayTutorial={() => {
          setCodexOpen(false);
          setTutorial(createInitialTutorialState(true));
        }}
        onClose={() => setCodexOpen(false)}
      />

      <SaveSlotsModal
        open={savesOpen}
        canSaveCurrent={screen === "game" && sessionMode === "live" && effectivePersistence !== null}
        slots={saveSlots}
        onSaveToSlot={(slotId, label) => void handleSaveToSlot(slotId, label)}
        onLoadFromSlot={(slotId) => void handleLoadFromSlot(slotId)}
        onDeleteSlot={handleDeleteSlot}
        onExportFile={() => void handleExportSave()}
        onTriggerImportFile={() => importFileInputRef.current?.click()}
        onClose={() => setSavesOpen(false)}
      />

      <SettingsModal
        open={settingsOpen}
        illustrated={illustrated}
        onChangeArtwork={setIllustrated}
        onChangeScore={score => setAudioPrefs(uiAudio.setScore(score))}
        audioPrefs={audioPrefs}
        playbackSpeed={playback.speed}
        tooltipsEnabled={tooltipsEnabled}
        shortcutsEnabled={shortcutsEnabled}
        shortcuts={shortcuts}
        onChangeAudioMuted={(m) => setAudioPrefs(uiAudio.setMuted(m))}
        onChangeMusic={(v) => setAudioPrefs(uiAudio.setMusicVolume(v))}
        onChangeAudioVolume={(v) => setAudioPrefs(uiAudio.setVolume(v))}
        onChangePlaybackSpeed={handleSpeedChange}
        onToggleTooltips={setTooltipsEnabled}
        onToggleShortcutsEnabled={setShortcutsEnabled}
        onUpdateShortcut={(key, val) => setShortcuts(prev => rebind(prev, key, val))}
        onClose={() => setSettingsOpen(false)}
      />

      <ConfirmDialog
        open={confirmConcedeOpen}
        title="Concede Operation?"
        message="Ending this operation early awards victory to your opponent and unlocks the post-match debrief and role-filtered replay scrubber."
        confirmLabel="Concede Operation"
        destructive
        onConfirm={() => {
          setConfirmConcedeOpen(false);
          if (session?.concede === undefined) {
            return;
          }
          void session
            .concede()
            .then((ok) => {
              if (!ok) {
                notifyUserStatus("Unable to concede operation.", "error", true);
              }
            })
            .catch(() => {
              notifyUserStatus("Unable to concede operation.", "error", true);
            });
        }}
        onCancel={() => setConfirmConcedeOpen(false)}
      />

      <input
        ref={importFileInputRef}
        type="file"
        accept=".scsave,text/plain"
        class="sr-only"
        aria-label="Import Snapshot File"
        onChange={(e) => {
          const input = e.currentTarget as HTMLInputElement;
          const file = input.files?.[0];
          input.value = "";
          if (file === undefined) return;
          void file
            .text()
            .then((text) => handleImportSaveText(text))
            .catch(() =>
              notifyUserStatus("Import failed: unable to read selected file.", "error", true),
            );
        }}
      />
    </>
  );

  // Home / Title Screen
  if (screen === "home") {
    return (
      <Artwork.Provider value={cast}>
        <HomeScreen
          campaign={campaign}
          assetMap={assetMap}
          autosave={autosaveMetadata}
          tutorialCompleted={tutorialCompletedEver}
          isDesktopApp={desktopBridge !== null}
          onStartTutorial={handleStartTutorial}
          onContinueAutosave={() => {
            if (autosaveMetadata !== null) {
              void handleLoadFromSlot(AUTOSAVE_SLOT_ID);
            }
          }}
          onNewOperation={() => { setSetupDraft(null); setSetupOpen(true); }}
          onLoadOperation={() => {
            setSaveSlots(listSaveSlotMetadata(getSafeLocalStorage()));
            setSavesOpen(true);
          }}
          onOpenCodex={() => {
            setCodexInitialTab("rules");
            setCodexOpen(true);
          }}
          onOpenSettings={() => setSettingsOpen(true)}
          {...(desktopBridge?.quit ? { onQuitDesktop: () => void desktopBridge.quit() } : {})}
        />
        {statusToast !== null && (
          <div
            class={statusToast.tone === "error" ? "sp-toast sp-toast-error" : "sp-toast"}
            role={statusToast.tone === "error" ? "alert" : "status"}
            data-testid="status-toast"
          >
            {statusToast.message}
          </div>
        )}
        {sharedModals}
      </Artwork.Provider>
    );
  }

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

  const fromSpace = activePrompt?.kind === "setup.placeForces" &&
    deploymentLocations(observed, activePrompt).size === 0;
  const activeTurnRole = observed.turnContext?.activeTurnRole ?? observed.viewerRole;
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
  const briefing = BUNDLED_SCENARIO_SUMMARIES.find((s) => s.id === catalog.scenarioId)?.briefing;
  const seatObjective = observed.viewerRole === "hegemony"
    ? briefing?.hegemonyObjective
    : briefing?.insurgentObjective;
  const scoringRule = `At the turn limit, Insurgent wins with ${vpInfo.threshold} VP or more. Hegemony wins below that threshold. Instant victory can end play earlier.`;
  const beatAnnouncement =
    playback.currentBeat !== null
      ? resolveBeatDisplaySummary(
          playback.currentBeat.kind,
          playback.currentBeat.summary,
          playback.currentBeat.detail,
          catalog,
        )
      : playback.lastAnnouncement;

  // Keep the result readable even at instant playback speed.
  const landing = playback.applied.at(-1);
  const detection = playback.applied.at(-2);
  const landingReport = activePrompt?.kind === "ops.move" && landing?.kind === "movement.transport_landed"
    ? [landing, ...(detection?.kind.startsWith("detection.") ? [detection] : [])]
        .map(event => resolveBeatDisplaySummary(event.kind, event.summary, event.detail, catalog)).join(" · ")
    : null;

  // Track recent visible activity since the player's last committed order for map badges & AI turn recap.
  const recentBeats = playback.applied.slice(lastPlayerBeatIdx);
  const recentActivityEnvironIds = new Set<string>();
  const recentNotableLines: string[] = [];
  for (const beat of recentBeats) {
    const det = beat.detail;
    if (det) {
      for (const key of ["environId", "destinationEnvironId", "originEnvironId"] as const) {
        const val = det[key];
        if (typeof val === "string") recentActivityEnvironIds.add(val);
      }
    }
    if (!beat.kind.endsWith(".phase_started") && !beat.kind.includes("passed")) {
      recentNotableLines.push(resolveBeatDisplaySummary(beat.kind, beat.summary, beat.detail, catalog));
    }
  }
  const unreadLogCount = rightTab === "log" ? 0 : Math.max(0, playback.applied.length - lastSeenLogLen);
  const showLiveBeatBar = (playback.queue.length > 0 || playbackPaused) && beatAnnouncement.length > 0;
  const showRecentRecap = !showLiveBeatBar && recentNotableLines.length > 0 &&
    recapDismissedAt !== playback.applied.length && playback.applied.length > lastPlayerBeatIdx &&
    sessionMode === "live";
  const latestDramaticBeat = showRecentRecap ? findLatestDramaticBeat(recentBeats, drawerOpen) : null;
  const isInterruptWindow = activeTurnRole !== decidingRole;
  const currentChapter = tutorial.enabled ? TUTORIAL_CHAPTERS[tutorial.chapterIndex] : undefined;
  const terminalOutcome =
    observed.phase === "game_over"
      ? resolveTerminalOutcome(observed, catalog, liveVictoryPreview, vpInfo)
      : null;

  const playableIds = BUNDLED_SCENARIO_OPTIONS.map((o) => o.id);
  const currentScnIdx = playableIds.indexOf(scenarioId);
  const nextScenarioId =
    currentScnIdx >= 0 && currentScnIdx < playableIds.length - 1
      ? playableIds[currentScnIdx + 1]
      : undefined;

  const insCrestPath = catalog.factions.find((f) => f.role === "insurgent")?.assetRefs?.crest;
  const hegCrestPath = catalog.factions.find((f) => f.role === "hegemony")?.assetRefs?.crest;
  const selectToken = (token: DeploymentTokenRef) => {
    uiAudio.play("select");
    setDeploymentDraft(prev => prev && { ...prev, selectedToken: token });
  };
  const unstage = (token: DeploymentTokenRef) => {
    uiAudio.play("select");
    setDeploymentDraft(prev => prev && unassignToken(prev, token));
  };
  const startingGear = observed.viewerRole === "insurgent" &&
    campaign.scenarios.some(s => s.id === catalog.scenarioId && s.startingForces.insurgent.possessionIds.length > 0);
  const mapDeploymentProps =
    deploymentRoster !== null && deploymentDraft !== null && deploymentEval !== null
      ? {
          active: true,
          roster: deploymentRoster,
          selectedToken: deploymentDraft.selectedToken,
          editable: playback.inputUnlocked && !deploymentSubmitting,
          onAssignToken: handleAssignDeployToken,
          onUnassignToken: unstage,
          onSelectToken: selectToken,
          entersFromSpace: deploymentRoster.entersFromSpace,
          role: deploymentRoster.role,
          selectedLabel: selectedDeployLabel,
          selectedKind: deploymentDraft.selectedToken?.kind ?? null,
          summariesByEnvironId: deploymentEval.byId,
          onClickEnvironForDeploy: handleClickEnvironForDeploy,
          onOpenMobileStaging: () => {
            panelTrigger.current = document.activeElement as HTMLElement;
            setRightTab("deploy");
            setRightPanelOpenMobile(true);
          },
        }
      : null;

  return (
    <Artwork.Provider value={cast}>
    <div
      class="sp-shell"
      data-viewer-role={observed.viewerRole}
      data-session-mode={sessionMode}
    >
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
          <button
            type="button"
            class="sp-brand-btn"
            aria-label="Return to Main Menu"
            onClick={() => setScreen("home")}
          >
            <svg aria-hidden="true" width="24" height="24" viewBox="0 0 32 32" fill="none" stroke="var(--sp-gold)" stroke-width="1.6">
              <circle cx="16" cy="16" r="11" stroke-dasharray="14.3 3" transform="rotate(8 16 16)" />
              <path fill="var(--sp-gold)" stroke="none" d="M16 0l3 13 11 3-11 3-3 13-3-13-11-3 11-3z"/>
            </svg>
            <span class="sp-brand">
              {BUNDLED_IS_PRODUCT_CAMPAIGN ? campaign.manifest.name : "Starcell Survey"}
            </span>
          </button>

          <span class="sp-pill" data-testid="turn-indicator">
            {`Turn ${observed.turn}/${observed.turnContext?.turnLimit ?? catalog.turnLimit}`}
          </span>

          <Tooltip
            content={{
              title: "Insurgent Victory Points",
              badge: `${vpInfo.vp}/${vpInfo.threshold} VP`,
              body: scoringRule,
              ...(seatObjective ? { details: [seatObjective] } : {}),
            }}
            enabled={tooltipsEnabled && !objectivesOpen}
          >
            <button ref={vpButton} class="sp-pill sp-pill-vp" data-testid="vp-tracker" type="button"
              aria-expanded={objectivesOpen} aria-controls="sp-objectives"
              onClick={() => { setObjectivesOpen(prev => !prev); setMoreOpen(false); }}
              onKeyDown={e => { if (e.key === "Escape") setObjectivesOpen(false); }}>
              {`Insurgent VP ${vpInfo.vp}/${vpInfo.threshold}`}
              <span aria-hidden="true">{objectivesOpen ? "▴" : "▾"}</span>
            </button>
          </Tooltip>

          {initial.showDevChrome && (
            <>
              <label class="sr-only" for="sp-mode-select">Session Mode</label>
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
                  <label class="sr-only" for="sp-scenario-select">Scenario</label>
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

                  <label class="sr-only" for="sp-role-select">Playable Faction</label>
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
                  <label class="sr-only" for="sp-preset-select">Demo Preset</label>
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
                    <option value="u2_movement_privacy">U2 Movement &amp; Privacy</option>
                    <option value="u3_search_combat_items">U3 Search, Combat &amp; Items</option>
                    <option value="u4_rebellion_missions">U4 Rebellion &amp; Missions</option>
                    <option value="u5_full_loop">U5 Full Solo Loop</option>
                  </select>
                </>
              )}
            </>
          )}
        </div>

        <div class="sp-header-group" data-compact={BUNDLED_IS_PRODUCT_CAMPAIGN && !initial.showDevChrome}
          data-expanded={moreOpen}>
          <label class="sr-only" for="sp-speed-select">Playback Speed</label>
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
                : formatUndoBlockedTooltip(observed.undoStatus?.blockedReason)
            }
            onClick={() => void handleUndo()}
          >
            Undo
          </button>

          {BUNDLED_IS_PRODUCT_CAMPAIGN && !initial.showDevChrome ? (
            <>
              <button type="button" class="sp-more" aria-expanded={moreOpen}
                onClick={() => { setMoreOpen(prev => !prev); setObjectivesOpen(false); }}>
                {moreOpen ? "Less ▴" : "More ▾"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setSaveSlots(listSaveSlotMetadata(getSafeLocalStorage()));
                  setSavesOpen(true);
                }}
              >
                Saves
              </button>
              <button
                type="button"
                onClick={() => {
                  setCodexInitialTab("rules");
                  setCodexOpen(true);
                }}
              >
                Codex
              </button>
              <button
                type="button"
                class={tutorial.enabled ? "sp-btn-active" : ""}
                onClick={() => {
                  setTutorial(prev => prev.enabled ? { ...prev, enabled: false } :
                    syncTutorialToPrompt({ ...prev, enabled: true, minimized: false }, activePrompt?.kind ?? null));
                }}
              >
                Guide
              </button>
              <button
                type="button"
                aria-label={audioPrefs.muted ? "Unmute Audio" : "Mute Audio"}
                onClick={() => setAudioPrefs(uiAudio.setMuted(!audioPrefs.muted))}
              >
                {audioPrefs.muted ? "Muted" : "Audio"}
              </button>
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
              >
                Settings
              </button>
              {session?.concede !== undefined && observed.phase !== "game_over" && (
                <button
                  type="button"
                  onClick={() => setConfirmConcedeOpen(true)}
                >
                  Concede
                </button>
              )}
            </>
          ) : (
            <>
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
            </>
          )}

          <button
            type="button"
            ref={panelButton}
            class="sp-panel-drawer-toggle"
            aria-expanded={rightPanelOpenMobile}
            onClick={(e) => {
              panelTrigger.current = e.currentTarget;
              if (canDock) setDrawerOpen(false);
              setRightPanelOpenMobile((prev) => !prev);
            }}
          >
            Panel
          </button>
        </div>
      </header>

      {/* 56px Phase Rail separating Whose Turn from Who Decides */}
      <nav
        class={`sp-phase-rail${currentChapter?.focusTarget === "phase-rail" ? " sp-tutorial-spot" : ""}`}
        aria-label="Phase rail"
      >
        <div class="sp-phase-roles" data-interrupt={isInterruptWindow || undefined}>
          <div class="sp-role-indicator" data-testid="active-turn-role">
            <span class="sr-only">Whose Turn</span>
            <span
              class={
                activeTurnRole === "insurgent"
                  ? "sp-chip sp-chip-insurgent"
                  : "sp-chip sp-chip-hegemony"
              }
            >
              {(activeTurnRole === "insurgent" ? insCrestPath : hegCrestPath) &&
                assetMap[(activeTurnRole === "insurgent" ? insCrestPath : hegCrestPath)!] && (
                  <img
                    src={assetMap[(activeTurnRole === "insurgent" ? insCrestPath : hegCrestPath)!]}
                    alt=""
                    aria-hidden="true"
                    width="13"
                    height="13"
                  />
                )}
              {activeTurnRole === "insurgent" ? "INSURGENT TURN" : "HEGEMONY TURN"}
            </span>
          </div>

          <div class="sp-role-indicator" data-testid="deciding-role">
            <span class="sr-only">Who Decides</span>
            <span
              class={
                isInterruptWindow
                  ? "sp-chip sp-chip-interrupt"
                  : decidingRole === "insurgent"
                    ? "sp-chip sp-chip-insurgent"
                    : "sp-chip sp-chip-hegemony"
              }
            >
              {isInterruptWindow ? "⚡ " : ""}
              {decidingRole === "insurgent" ? "INSURGENT DECIDES" : "HEGEMONY DECIDES"}
            </span>
          </div>
        </div>

        <TurnSequence observed={observed} prompt={activePrompt} tooltips={tooltipsEnabled} />
      </nav>

      {objectivesOpen && (
        <Objectives observed={observed} catalog={catalog} score={vpInfo}
          contributions={liveVictoryPreview?.kind === "exact" ? liveVictoryPreview.value.contributions : undefined}
          objective={seatObjective ?? scoringRule}
          onClose={() => { setObjectivesOpen(false); vpButton.current?.focus(); }} />
      )}

      {/* Main Content Area */}
      <main class="sp-main">
        <aside class="sp-left-rail" aria-label="System objectives and seat info">
          <section class="sp-section">
            <h3>Your command</h3>
            <div class="sp-muted" data-testid="session-mode-label">
              {session?.modeLabel ?? "SeatClient"}
            </div>
            <div>
              <strong>{`Seat: ${observed.viewerRole === "insurgent" ? "Insurgent" : "Hegemony"}`}</strong>
            </div>
            {initial.showDevChrome && (
              <>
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
              </>
            )}
          </section>

          <section class="sp-section">
            <h3>Victory Objectives</h3>
            <div class="sp-muted">{`Scenario: ${catalog.scenarioName}`}</div>
            <p class="sp-seat-objective">{seatObjective ?? scoringRule}</p>
            <div class="sp-muted">{`Deck Draw Pile: ${observed.deckSummary?.drawPileCount ?? 0}`}</div>
            <button
              type="button"
              class="sp-btn-xs"
              style="margin-top:6px;"
              onClick={() => {
                setCodexInitialTab("tables");
                setCodexOpen(true);
              }}
            >
              Open Reference Tables
            </button>
          </section>
        </aside>

        <MoveTargets.Provider value={moveTargets}>
          <div class="sp-center">
            {latestDramaticBeat !== null ? (
              <ResolutionCard
                beat={latestDramaticBeat}
                catalog={catalog}
                extraCount={Math.max(0, recentNotableLines.length - 1)}
                onOpenLog={(trigger) => {
                  setDrawerOpen(false);
                  setRightTab("log");
                  if (window.matchMedia("(max-width: 1279px)").matches) {
                    panelTrigger.current = trigger;
                    setRightPanelOpenMobile(true);
                  }
                }}
                onDismiss={() => setRecapDismissedAt(playback.applied.length)}
              />
            ) : (showLiveBeatBar || showRecentRecap) && (
              <div
                class={`sp-telemetry-bar${showLiveBeatBar ? " sp-telemetry-live" : ""}`}
                data-testid="live-telemetry-bar"
              >
                <span class="sp-telemetry-kicker">
                  {showLiveBeatBar
                    ? `Resolving (${playback.queue.length} queued)`
                    : recentNotableLines.length === 1
                      ? "Latest event"
                      : `${recentNotableLines.length} recent events`}
                </span>
                <span class="sp-telemetry-text">
                  {showLiveBeatBar
                    ? beatAnnouncement
                    : recentNotableLines.slice(-2).join(" · ")}
                </span>
                {showRecentRecap && (
                  <div class="sp-telemetry-actions">
                    <button
                      type="button"
                      class="sp-btn-xs"
                      onClick={(e) => {
                        setDrawerOpen(false);
                        setRightTab("log");
                        if (window.matchMedia("(max-width: 1279px)").matches) {
                          panelTrigger.current = e.currentTarget;
                          setRightPanelOpenMobile(true);
                        }
                      }}
                    >
                      View log →
                    </button>
                    <button
                      type="button"
                      class="sp-btn-xs"
                      aria-label="Dismiss recent activity"
                      onClick={() => setRecapDismissedAt(playback.applied.length)}
                    >
                      ×
                    </button>
                  </div>
                )}
              </div>
            )}
            {viewMode === "map" ? (
              <StarSystemMap
                observed={observed}
                catalog={catalog}
                selectedPlanetId={selectedPlanetId}
                selectedEnvironId={selectedEnvironId}
                onSelectEnviron={inspectLocation}
                assetMap={assetMap}
                tooltipsEnabled={tooltipsEnabled}
                activePrompt={activePrompt}
                highlightTarget={currentChapter?.focusTarget === "map"}
                deployment={rightTab === "deploy" ? mapDeploymentProps : null}
                recentActivityEnvironIds={recentActivityEnvironIds}
              />
            ) : (
              <ListViewTable
                observed={observed}
                catalog={catalog}
                selectedEnvironId={selectedEnvironId}
                onSelectEnviron={inspectLocation}
                deployment={rightTab === "deploy" ? mapDeploymentProps : null}
              />
            )}
          </div>
        </MoveTargets.Provider>
        {rightPanelOpenMobile && (
          <div class="sp-panel-shade" aria-hidden="true" onClick={() => setRightPanelOpenMobile(false)} />
        )}
        <RightPanel
          openMobile={rightPanelOpenMobile}
          onCloseMobile={() => setRightPanelOpenMobile(false)}
          returnFocusEl={panelTrigger.current}
          fallbackFocusEl={panelButton.current}
          activeTab={rightTab}
          onSelectTab={setRightTab}
          onLocate={(planetId, environId) => {
            inspectLocation(planetId, environId);
            requestAnimationFrame(() => {
              document.getElementById("inspector-inspect")?.focus();
              document.querySelector(`[data-environ-id="${CSS.escape(environId)}"]`)
                ?.scrollIntoView({ block: "nearest", inline: "nearest" });
            });
          }}
          observed={observed}
          catalog={catalog}
          queries={session?.queries ?? null}
          selectedPlanetId={selectedPlanetId}
          selectedEnvironId={selectedEnvironId}
          playbackLog={playback.applied}
          seededEvents={seededEvents}
          assetMap={assetMap}
          tooltipsEnabled={tooltipsEnabled}
          highlightTarget={currentChapter?.focusTarget === "inspect"}
          unreadLogCount={unreadLogCount}
          showDeployTab={deploymentRoster !== null}
          deploymentTabContent={
            deploymentRoster !== null &&
            deploymentDraft !== null &&
            deploymentEval !== null &&
            deploymentCommitState !== null ? (
              <DeploymentPanel
                observed={observed}
                catalog={catalog}
                roster={deploymentRoster}
                draft={deploymentDraft}
                environSummaries={deploymentEval.list}
                commitState={deploymentCommitState}
                inputUnlocked={playback.inputUnlocked}
                submitting={deploymentSubmitting}
                assetMap={assetMap}
                tooltipsEnabled={tooltipsEnabled}
                onSelectToken={selectToken}
                onAssignToken={handleAssignDeployToken}
                onUnassignToken={unstage}
                {...(startingGear ? { onReviewGear: () => handleCommitDeployment(true) } : {})}
                onAutoDeploy={() => {
                  uiAudio.play("confirm");
                  setDeploymentDraft((prev) =>
                    prev === null
                      ? prev
                      : autoDeployForces(observed, catalog, deploymentRoster, prev),
                  );
                }}
                onUndo={() => {
                  uiAudio.play("select");
                  setDeploymentDraft((prev) => (prev === null ? prev : undoDeploymentStep(prev)));
                }}
                onClear={() => {
                  uiAudio.play("select");
                  setDeploymentDraft((prev) =>
                    prev === null
                      ? prev
                      : clearDeploymentDraft(prev, deploymentRoster, catalog, observed),
                  );
                }}
                onReset={() => {
                  uiAudio.play("select");
                  setDeploymentDraft(resetDeploymentDraft(deploymentRoster, catalog, observed));
                }}
                onCommit={() => handleCommitDeployment()}
              />
            ) : null
          }
        />
        <DecisionDrawer
          key={deploymentEpoch}
          docked={canDock}
          onMoveTargets={setMoveOptions}
          onOpenPanelTab={(tab) => {
            setDrawerOpen(false);
            setRightTab(tab);
            if (window.matchMedia("(max-width: 1279px)").matches) {
              panelTrigger.current = openDrawerTriggerRef.current;
              setRightPanelOpenMobile(true);
            }
          }}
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
          assetMap={assetMap}
          tooltipsEnabled={tooltipsEnabled}
          playbackLog={playback.applied}
          seededEvents={seededEvents}
        />
        <TutorialOverlay
          state={tutorial}
          observed={observed}
          activePrompt={activePrompt}
          catalog={catalog}
          onPrev={() => setTutorial((prev) => stepTutorialChapter(prev, -1))}
          onNext={() => setTutorial((prev) => stepTutorialChapter(prev, 1))}
          onToggleMinimize={() => setTutorial((prev) => ({ ...prev, minimized: !prev.minimized }))}
          onExit={() => setTutorial(prev => ({ ...prev, enabled: false }))}
          onFinish={handleFinishTutorial}
        />
      </main>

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
          {terminalOutcome !== null ? (
            <div data-testid="terminal-outcome" style="display:flex;flex-direction:column;gap:2px;">
              <strong>{terminalOutcome.headline}</strong>
              <span class="sp-muted">
                {observed.terminalOutcome?.reason === "concession" ? debriefReason(terminalOutcome, observed, catalog)
                  : `${terminalOutcome.reason} · Final Insurgent VP: ${terminalOutcome.finalVp}/${terminalOutcome.vpThreshold}`}
              </span>
            </div>
          ) : activePrompt !== null && activeCopy !== null ? (
            <>
              <strong>{!initial.showDevChrome && fromSpace ? "Enter from space" : activeCopy.title}</strong>
              <span class="sp-muted">
                {initial.showDevChrome ? `${activePrompt.kind} · Surface: ${activePresentation?.surface ?? "slideover"} · ${
                  playback.inputUnlocked ? "Ready for input" : `Playing beat (${playback.queue.length} queued)`
                }` : !playback.inputUnlocked ? (beatAnnouncement || "Resolving previous orders…") : landingReport ?? (fromSpace
                  ? "Choose your equipment or confirm the suggested loadouts. Land during movement."
                  : requiresLanding(activePrompt) ? "Choose one landing site for all flights. Each ship checks detection separately."
                  : activeCopy.description)}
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
            <>
              <button
                type="button"
                onClick={() => setPlaybackPaused((p) => !p)}
              >
                {playbackPaused ? "Resume" : "Pause"}
              </button>
              {playbackPaused && (
                <button
                  type="button"
                  onClick={() => setPlayback((prev) => advancePlaybackBeat(prev, catalogRef.current))}
                >
                  Step
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setPlaybackPaused(false);
                  setPlayback((prev) => skipAllPlaybackBeats(prev, catalogRef.current));
                }}
              >
                Skip Beats
              </button>
            </>
          )}

          {terminalOutcome !== null && (
            <button
              type="button"
              class="sp-btn-primary"
              data-role={observed.viewerRole}
              onClick={() => setDebriefDismissed(false)}
            >
              View Debrief &amp; Replay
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
                onClick={canDock && drawerOpen ? handleCloseDrawer : reviewOrders}
              >
                {canDock && drawerOpen ? "Return to board"
                  : !initial.showDevChrome && deploymentRoster ? "Staging tray"
                  : hasPlacements ? "Review deployment →"
                  : initial.showDevChrome ? `Open ${activeCopy.title}` : "Review orders →"}
              </button>

              {!(canDock && drawerOpen) && activePresentation?.passLabel !== null &&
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

      <HelpDialog
        open={helpOpen}
        shortcutsEnabled={shortcutsEnabled}
        shortcuts={shortcuts}
        onToggleShortcutsEnabled={setShortcutsEnabled}
        onUpdateShortcut={(key, val) => setShortcuts(prev => rebind(prev, key, val))}
        onClose={handleCloseHelp}
        returnFocusEl={openHelpTriggerRef.current}
        fallbackFocusEl={actionBarRef.current}
      />

      {terminalOutcome !== null && (
        <PostMatchModal
          open={terminalOutcome !== null && !debriefDismissed}
          outcome={terminalOutcome}
          tutorialActive={tutorial.enabled}
          onReviewTutorial={() => {
            setTutorial(prev => ({ ...stepTutorialChapter(prev, TUTORIAL_CHAPTERS.length), minimized: false }));
            setDebriefDismissed(true);
          }}
          observed={observed}
          catalog={catalog}
          assetMap={assetMap}
          seededEvents={seededEvents}
          playbackLog={playback.applied}
          hasNextScenario={nextScenarioId !== undefined}
          onPlayAgain={() => {
            setDebriefDismissed(false);
            setSeed(`${campaign.manifest.id}-${Date.now().toString(36)}`);
            setSessionNonce((n) => n + 1);
          }}
          onNextScenario={() => {
            if (!nextScenarioId) return;
            setScenarioId(nextScenarioId);
            setDebriefDismissed(false);
            setSessionNonce((n) => n + 1);
          }}
          onSwitchFaction={() => {
            setSeatRole((r) => (r === "insurgent" ? "hegemony" : "insurgent"));
            setDebriefDismissed(false);
            setSessionNonce((n) => n + 1);
          }}
          onMainMenu={() => setScreen("home")}
          onClose={() => setDebriefDismissed(true)}
        />
      )}

      {sharedModals}
    </div>
    </Artwork.Provider>
  );
}
