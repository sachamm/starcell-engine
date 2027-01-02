import { explainVictory } from "../../rules/queries/index.js";
import { findShortestSpaceRoute } from "../../rules/queries/province-queries.js";
import { computeEnvironStackingUsage } from "../../rules/queries/stacking.js";
import {
  resolveEffectiveUnitTemplate,
  templateSupportsEnvironType,
  unitCanOccupySurface,
} from "../../core/unit-resolve.js";
import type { RetainedPlaybackWindow, VisiblePrompt, RoleView } from "../../core/client.js";
import type { PostMatchDisclosurePayload } from "../../core/session.js";
import type { ObservedStateV2 } from "../../core/observation.js";
import { foldRetainedPlayback, formatRetainedHistory, seekPlaybackHistory, playbackCursorForBeat,
  setPlaybackPaused as pausePlayback } from "../view-model/playback.js";
import type { ProvinceBoardRenderContext } from "./components/DecisionDrawer.js";
import { ProvinceMap } from "./components/ProvinceMap.js";
import { OrbitBoxCard } from "./components/OrbitBoxCard.js";
import { HqIntelPanel } from "./components/HqIntelPanel.js";
import { ForceStoreBoard } from "./components/ForceStoreBoard.js";
import { SpaceMovementBoard } from "./components/SpaceMovementBoard.js";
import { SpaceCombatStage } from "./components/SpaceCombatStage.js";
import { TransitInterruptStage } from "./components/TransitInterruptStage.js";
import { CarrierManifestBoard } from "./components/CarrierManifestBoard.js";
import { LandingBlockadeBoard } from "./components/LandingBlockadeBoard.js";
import { RepairBoard } from "./components/RepairBoard.js";
import { HqSweepBoard } from "./components/HqSweepBoard.js";
import { matchesShortcut, readPreferences, rebind, writePreferences } from "./preferences.js";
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
  listEligibleDrawerItemIds,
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
  MANUAL_SLOT_IDS,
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
  loadBundledPublicCampaignPack,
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
  AsyncSlotStorage,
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
  return `${mode}:${scenarioId}:${role}`;
}

interface Toast {
  readonly message: string;
  readonly tone: "info" | "warning" | "error";
}

export function queueToast(queue: readonly Toast[], next: Toast): readonly Toast[] {
  const pending = queue.filter(t => t.tone !== "info");
  if (next.tone === "info" && pending.length) return pending;
  return [...pending, next];
}

export function effectivePrompt(prompt: VisiblePrompt | null, focusedKind?: DecisionKind) {
  const available = prompt?.context["availableKinds"];
  return prompt && focusedKind && Array.isArray(available) && available.includes(focusedKind)
    ? { ...prompt, kind: focusedKind } : prompt;
}

export function deploymentDraftKey(sessionKey: string, prompt: VisiblePrompt) {
  return JSON.stringify([sessionKey, prompt.draftResumeKey ?? prompt.promptId, prompt.kind]);
}

function downloadSave(payload: string | null, name: string) {
  if (!payload) throw new Error("Save unavailable.");
  const url = URL.createObjectURL(new Blob([payload], { type: "text/plain;charset=utf-8" }));
  const anchor = document.createElement("a");
  try {
    anchor.href = url;
    anchor.download = name + ".scsave";
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    URL.revokeObjectURL(url);
  }
}

// All commits go through the released seat's builder, including selections
// originating in a specialized board rather than the drawer's option list.
export function provinceBoardRenderer(ctx: ProvinceBoardRenderContext, observed: ObservedStateV2,
  selectedPlanetId: string, selectedEnvironId: string, warn: (message: string) => void, deploy: () => void) {
  const { prompt, catalog, legal, locked } = ctx;
  const { kind, context, role } = prompt;
  const ids = (key: string): string[] => {
    const value = context[key];
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  };
  const string = (key: string) => typeof context[key] === "string" ? context[key] : undefined;
  const number = (key: string) => typeof context[key] === "number" ? context[key] : undefined;
  const planetId = string("planetId") ?? selectedPlanetId;
  const battleId = string("battleId");
  const eligible = ids("eligibleUnitIds");
  const areas = [...observed.planets.flatMap(p => p.environs), ...Object.values(observed.orbits ?? {}),
    ...observed.driftStacks ?? []];
  const units = areas.flatMap(a => a.military).filter(u => u.kind === "revealed_unit").filter(u => u.role === role);
  const options = legal?.mode === "composed"
    ? legal.builder.describe(ctx.draft).options.flatMap(o => o.enabled && o.data ? [o.data] : [])
    : legal?.actions.map(a => a.payload) ?? [];
  type Data = Readonly<Record<string, unknown>>;
  function commit(data?: Data) {
    if (locked) return;
    const action = data && (legal?.mode === "composed" ? legal.builder.build(data) :
      legal?.actions.find(a => a.payload === data));
    if (action) void ctx.onSubmitAction(action);
    else warn("Review the available orders and select a legal option.");
  }
  const choose = (key: string, value: unknown) => commit(options.find(o => o[key] === value));
  const pass = () => {
    const action = legal && findLegalPassAction(legal);
    if (!locked && action) void ctx.onSubmitAction(action);
    else if (!locked) commit({ pass: true });
  };
  const common = { observed, catalog, disabled: locked, key: deploymentDraftKey("board", prompt) };
  const unitOption = (unitId: string) => {
    const unit = units.find(u => u.unitId === unitId);
    return { unitId, label: catalog.units.find(t => t.id === unit?.templateId)?.name ?? unitId,
      strength: unit?.spaceCombat ?? unit?.environCombat ?? 0 };
  };
  switch (kind) {
    case "province.purchaseUnits":
    case "province.upgradePdb":
      return <ForceStoreBoard {...common} mode={kind === "province.purchaseUnits" ? "purchase" : "upgrade_pdb"}
        onSkip={pass} onCommitPurchase={({ templateId, count, environType }) => commit({
          role, source: observed.phase.startsWith("setup") ? "setup_fp" : role === "hegemony" ? "turn_fp" : "off_map_fp",
          purchases: [{ unitTemplateId: templateId, count, ...(environType && { environType }) }],
        })} onCommitPdbUpgrade={d => commit({ role, planetId: d.planetId, action: d.operation })} />;
    case "province.deployReinforcements":
      return <button type="button" disabled={locked} onClick={deploy}>Review reinforcement placements</button>;
    case "province.orbitalRescue":
      // DecisionDrawer supplies the live mission summary and pilot selection.
      return null;
    case "space.move":
    case "space.hyperjump":
    case "space.recoverDrift":
    case "space.reorganizeOrbit": {
      const drift = observed.driftStacks?.find(s => s.role === role &&
        (!ids("eligibleStackIds").length || ids("eligibleStackIds").includes(s.id)));
      const from = string("fromSystemId") ?? string("systemId") ?? (kind === "space.recoverDrift" ? drift?.systemId : undefined) ??
        catalog.systems.find(s => s.planets.some(p => p.id === planetId))?.id ?? "";
      const destination = { kind: "orbit", planetId: selectedPlanetId };
      return <SpaceMovementBoard {...common} decisionKind={kind} fromSystemId={from}
        driftStack={drift} eligibleItemIds={listEligibleDrawerItemIds(ctx.observed, catalog, prompt, ctx.draft)}
        onPass={pass} onCommitSimple={() => commit(kind === "space.reorganizeOrbit" ? { planetId } :
          { unitIds: eligible, destination, stopInOrbit: true })}
        onCommitDriftRecovery={() => commit({ mover: { kind: "military_stack",
          unitIds: drift?.military.flatMap(u => u.kind === "revealed_unit" && u.role === role ? [u.unitId] : []) ?? eligible },
          targetSystemId: catalog.systems.find(s => s.planets.some(p => p.id === selectedPlanetId))?.id,
          waypointSystemIds: [], destination })}
        onCommitHyperjump={d => {
          const system = catalog.systems.find(s => s.id === d.toSystemId);
          const target = system?.planets.find(p => p.id === selectedPlanetId) ?? system?.planets[0];
          const pilot = areas.flatMap(a => a.operatives).find(o => o.role === role && o.transportId);
          const mover = d.mover.kind === "unit"
            ? { kind: "military_stack", unitIds: d.mover.unitIds ?? eligible, useConcealedNav2: !!d.useConcealedNav2 }
            : { kind: "personal_transport", pilotId: pilot?.id, transportId: pilot?.transportId, passengerIds: [] };
          commit({ mover: { ...mover, declaredItemIds: d.mover.declaredItemIds }, fromSystemId: from,
            toSystemId: d.toSystemId, waypointSystemIds: d.waypointSystemIds, destination: { kind: "orbit", planetId: target?.id } });
        }} />;
    }
    case "space.declareBattle":
    case "space.nameLeader":
    case "space.combatPosture":
    case "space.allocateLosses":
    case "space.fleetDetachAttack":
    case "space.rakeFire":
      return <SpaceCombatStage {...common} decisionKind={kind} planetId={planetId}
        attackerSpaceStrength={number("attackerSpaceStrength")} defenderSpaceStrength={number("defenderSpaceStrength")}
        lossCeiling={number("lossCeiling") ?? number("lossBudget")} maxFeasibleRemoval={number("maxFeasibleRemoval")}
        eligibleLeaderIds={ids("eligibleOperativeIds")} eligibleLossUnitIds={eligible.map(unitOption)}
        onPass={pass} onCommit={data => {
          if (kind === "space.nameLeader") commit({ battleId, leaderId: data["leaderId"], declaredItemIds: ctx.selectedItems });
          else if (kind === "space.allocateLosses") commit({ source: context["lossSource"] ?? context["source"] ??
            { kind: "space_battle", battleId }, selectedUnitIds: data["unitIds"], ...(battleId && { battleId }) });
          else if (kind === "space.rakeFire") choose("fire", true);
          else {
            const choices = options.filter(o => !o["pass"]);
            commit(choices.length === 1 ? choices[0] : ctx.draft);
          }
        }} />;
    case "space.interceptEntryExit":
    case "space.interceptStationary": {
      const handles = kind === "space.interceptStationary" ? ids("eligibleTargetStackIds") :
        [string("enteringStackId") ?? string("crossingId") ?? ""].filter(Boolean);
      return <TransitInterruptStage {...common} decisionKind={kind} planetId={planetId}
        crossingId={string("crossingId")} eligibleInterceptorUnitIds={eligible}
        totalInterceptorStrength={eligible.reduce((n, id) => n + unitOption(id).strength, 0)}
        targetStacks={handles.map((targetStackHandle, i) => ({ targetStackHandle, label: "Contact " + (i + 1),
          unitCount: number("unitCount") ?? 0, visibleStrength: number("visibleStrength") ?? 0 }))}
        onCommitIntercept={id => kind === "space.interceptStationary" ? choose("targetStackId", id) :
          commit(options.find(o => o["interceptorUnitIds"]))} onDecline={pass} />;
    }
    case "space.loadTransport":
    case "space.unloadTransport":
    case "space.transferCharacters":
      return <CarrierManifestBoard {...common} decisionKind={kind}
        candidateCarriers={units.filter(u => !eligible.length || eligible.includes(u.unitId))}
        candidateCargoUnits={units.filter(u => !u.mobile)} transferOperativeIds={ids("eligibleOperativeIds")}
        transferTargets={units.map(u => ({ id: u.unitId, label: unitOption(u.unitId).label }))}
        onCommitPair={(carrierUnitId, groundUnitId) => commit({ carrierUnitId, groundUnitId })}
        onCommitTransfer={(operativeId, unitId) => commit({ operativeId, destination: { kind: "military_unit", unitId } })}
        onDone={pass} />;
    case "landing.surfaceMove":
    case "landing.blockadeSelect":
    case "landing.determinedAssault":
      return <LandingBlockadeBoard {...common} decisionKind={kind}
        landingUnits={(ids("landingUnitIds").length ? ids("landingUnitIds") : eligible).map(unitOption)}
        opposingOrbitalBlockerCount={number("opposingOrbitalBlockerCount") ?? 0}
        onCommitLandingOrder={order => commit(kind === "landing.blockadeSelect" ?
          { planetId, landingPriorityOrder: order } : { planetId, origin: { kind: "orbit", planetId },
            targetEnvironId: selectedEnvironId, landingUnitIds: order, accompanyingOperativeIds: [], escortTransportIds: [] })}
        onCommitDeterminedAssault={yes => yes ? choose("declare", true) : pass()} onPass={pass} />;
    case "province.repairPossession":
    case "province.summonSovereign":
      return <RepairBoard {...common} mode={kind} sovereignId={string("sovereignId")}
        grantBudgetFp={number("grantBudgetFp")} repairerId={string("repairerId")}
        onCommitRepair={id => choose("itemId", id)} onSkip={pass}
        onCommitSovereignPurchase={id => commit(options.find(o => Array.isArray(o["purchases"]) &&
          o["purchases"].some(line => line.unitTemplateId === id)))} />;
    case "hq.setupSelect":
    case "hq.initiateRelocation":
    case "hq.sweep":
      return <HqSweepBoard {...common} observedLegacy={ctx.observed} decisionKind={kind}
        eligibleEnvironIds={ids("eligibleEnvironIds").length ? ids("eligibleEnvironIds") :
          observed.planets.flatMap(p => p.environs.map(e => e.id))}
        candidateItemIds={listEligibleDrawerItemIds(ctx.observed, catalog, prompt, ctx.draft)}
        hasEligibleOwnerTransport={options.some(o => !!o["transportId"])}
        onCommitSetup={id => choose("environId", id)} onCommitRelocation={id => choose("destinationEnvironId", id)}
        onCommitSweep={data => commit({ ...options.find(o => o["environId"] === data.environId && o["mode"] === data.mode), ...data })}
        onSkip={pass} />;
    default: return null;
  }
}

export function App({ clientFactory, staticMeta }: AppProps) {
  const initial = useMemo(() => parseInitialParams(), []);
  const campaign = useMemo(() => loadBundledPublicCampaignPack(), []);
  const assetMap = BUNDLED_CAMPAIGN_ASSET_MAP;
  const preferences = useMemo(readPreferences, []);
  const shell = useRef<HTMLDivElement>(null);
  const [illustrated, setIllustrated] = useState(preferences.illustrated);
  const [objectivesOpen, setObjectivesOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const vpButton = useRef<HTMLButtonElement | null>(null);
  const [reducedMotion, setReducedMotion] = useState(preferences.reducedMotion);
  const [announcementVerbosity, setAnnouncementVerbosity] = useState(preferences.announcementVerbosity);
  useEffect(() => {
    document.documentElement.dataset["reducedMotion"] = String(reducedMotion);
    return () => { delete document.documentElement.dataset["reducedMotion"]; };
  }, [reducedMotion]);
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
  const cast = useMemo(() => illustrated ? castPortraits(catalog ?? campaign, assetMap) : null,
    [catalog, campaign, assetMap, illustrated]);
  const [playback, setPlayback] = useState<PlaybackState>(() => createPlaybackState(preferences.speed));
  const playbackPaused = playback.paused;
  const [history, setHistory] = useState<{
    session: SeatSession<Role>;
    epoch: number;
    view: PlaybackState["displayedObserved"];
    window: RetainedPlaybackWindow;
  } | null>(null);
  const [floor, setFloor] = useState<RoleView["replayFloor"]>();
  const [disclosure, setDisclosure] = useState<PostMatchDisclosurePayload | null>(null);
  const referenceTables = staticMeta?.referenceTablesByTier?.[catalog?.ruleset.tier ?? "star_system"]
    ?? staticMeta?.referenceTables ?? [];
  const [seededEvents, setSeededEvents] = useState<readonly EventLogEntry[]>([]);
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [toasts, setToasts] = useState<readonly Toast[]>([]);
  const statusToast = toasts[0];
  const [hovered, setHovered] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const [drawerRejectionMessage, setDrawerRejectionMessage] = useState<string | null>(null);
  const [initError, setInitError] = useState<string | null>(null);
  const [initAttempt, setInitAttempt] = useState<number>(0);
  const [submitSeq, setSubmitSeq] = useState<number>(0);
  const [lastSubmittedKind, setLastSubmittedKind] = useState<string>("");

  const [viewMode, setViewMode] = useState<"map" | "list">(() =>
    typeof window !== "undefined" && window.matchMedia?.("(max-width: 639px)").matches ? "list" : "map");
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

  const [waypoints, setWaypoints] = useState<readonly string[]>([]);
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
  const [confirmQuickLoadOpen, setConfirmQuickLoadOpen] = useState<boolean>(false);
  const [debriefDismissed, setDebriefDismissed] = useState<boolean>(false);

  const slots = useMemo(() => new AsyncSlotStorage({
    compatible: meta => !meta || (meta.campaignId === campaign.manifest.id &&
      BUNDLED_SCENARIO_OPTIONS.some(s => s.id === meta.scenarioId)),
  }), [campaign]);
  const [rows, setRows] = useState(() => slots.listSlots());
  const refreshSlots = useCallback(() => setRows(slots.listSlots()), [slots]);
  const saveSlots = rows.flatMap(row => row.metadata ?? []);
  const [hydrated, setHydrated] = useState(false);
  const startupPromiseRef = useRef<Promise<void> | null>(null);
  const [resumeMarker, setResumeMarker] = useState<ReturnType<AsyncSlotStorage["getUnfinishedSessionMarker"]>>(null);
  const autosaveEnabled = useRef(false);
  const deepLink = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("mode") === "live";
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
  const [deploymentSource, setDeploymentSource] = useState<"staged_purchase" | "scheduled_reinforcement">("staged_purchase");
  const [deploymentSubmitting, setDeploymentSubmitting] = useState<boolean>(false);
  const [deploymentEpoch, setDeploymentEpoch] = useState<number>(0);
  const retained =
    history !== null && history.session === session && history.epoch === deploymentEpoch
      ? history.window
      : null;
  const [aiStatus, setAiStatus] = useState<{
    readonly state: "idle" | "running" | "failed";
    readonly message: string | null;
    readonly failures: number;
  }>({ state: "idle", message: null, failures: 0 });
  const [storageRecoveryMessage, setStorageRecoveryMessage] = useState<string | null>(null);

  const [shortcutsEnabled, setShortcutsEnabled] = useState(preferences.shortcutsEnabled);
  const [shortcuts, setShortcuts] = useState<ShortcutMap>(preferences.shortcuts);
  useEffect(() => {
    writePreferences({ speed: playback.speed, tooltips: tooltipsEnabled, shortcutsEnabled, shortcuts, illustrated, reducedMotion, announcementVerbosity });
  }, [playback.speed, tooltipsEnabled, shortcutsEnabled, shortcuts, illustrated, reducedMotion, announcementVerbosity]);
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
  const candidateSession = useRef<SeatSession | null>(null);
  const saveEpoch = useRef(0);
  const awaitingRelease = useRef<PlaybackState["latestView"]>(null);
  const deploymentDrafts = useRef(new Map<string, DeploymentDraftState>());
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
    confirmConcedeOpen ||
    confirmQuickLoadOpen;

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
    (message: string, tone: Toast["tone"] = "info", showVisibleToast = true) => {
      setStatusMessage(tone === "info" ? message : "");
      if (showVisibleToast) setToasts(queue => queueToast(queue, { message, tone }));
    }, [],
  );

  useEffect(() => {
    let disposed = false;
    const p = slots.startup().then(async () => {
      const marker = deepLink || !initial.startAtHome ? null : await slots.revalidateResume();
      if (disposed) return;
      setResumeMarker(marker);
      refreshSlots();
      setHydrated(true);
    }).catch(() => notifyUserStatus("Unable to open saved operations.", "error"));
    startupPromiseRef.current = p;
    return () => { disposed = true; };
  }, [slots, deepLink, refreshSlots, notifyUserStatus]);

  useEffect(() => {
    if (!hydrated || screen !== "game" || sessionMode !== "live") return;
    let disposed = false;
    void slots.acquireActiveSession(deepLink).then(enabled => {
      if (disposed) slots.releaseActiveSession();
      else autosaveEnabled.current = enabled;
    }).catch(() => notifyUserStatus("Autosave is unavailable.", "warning"));
    return () => {
      disposed = true;
      autosaveEnabled.current = false;
      slots.releaseActiveSession();
    };
  }, [slots, hydrated, screen, sessionMode, deepLink, notifyUserStatus]);

  useEffect(() => {
    if (!statusToast) {
      setHovered(false);
      setFocusWithin(false);
    }
  }, [statusToast]);

  const timer = useRef({ toast: statusToast, remaining: 6000 });
  useEffect(() => {
    if (statusToast?.tone !== "info" || hovered || focusWithin) return;
    if (timer.current.toast !== statusToast) timer.current = { toast: statusToast, remaining: 6000 };
    const start = performance.now();
    const id = window.setTimeout(() => setToasts(q => q[0] === statusToast ? q.slice(1) : q), timer.current.remaining);
    return () => {
      window.clearTimeout(id);
      timer.current.remaining -= performance.now() - start;
    };
  }, [statusToast, hovered, focusWithin]);

  const toast = statusToast && (
    <div class={`sp-toast sp-toast-${statusToast.tone}`} data-tone={statusToast.tone}
      role={statusToast.tone !== "info" ? "alert" : screen === "home" ? "status" : "region"}
      aria-label="Notification" data-testid="status-toast" tabIndex={0}
      onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
      onFocusIn={() => setFocusWithin(true)}
      onFocusOut={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusWithin(false); }}>
      <span class="sp-toast-message">{statusToast.message}</span>
      {statusToast.tone !== "info" && <button type="button" class="sp-toast-dismiss"
        aria-label="Dismiss notification" onClick={() => {
          setHovered(false);
          setFocusWithin(false);
          setToasts(q => q.slice(1));
        }}>Dismiss</button>}
    </div>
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

  // Bind strictly to a single SeatClient<R> session whenever in active game screen
  useEffect(() => {
    sessionReadyRef.current = false;
    lastDeployKeyRef.current = null;
    setDeploymentDraft(null);
    setDeploymentSubmitting(false);
    if (screen === "home") {
      setSession(null);
      return;
    }
    const restored = candidateSession.current;
    candidateSession.current = null;
    let created: SeatSession;
    try {
      created = restored ?? clientFactory({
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
    } catch {
      setInitError("Failed to initialize bound seat view.");
      setPlayback(prev => createPlaybackState(prev.speed));
      return;
    }
    setSession(created);
    setWaypoints([]);
    setDeploymentSource("staged_purchase");
    setDrawerOpen(false);
    setDebriefDismissed(false);
    setHistory(null);
    setDisclosure(null);
    setPlayback(prev => createPlaybackState(prev.speed));
    deploymentDrafts.current.clear();
    setStatusMessage("");
    setToasts(q => q.filter(t => t.tone !== "info"));
    setDrawerRejectionMessage(null);
    setInitError(null);
    setStorageRecoveryMessage(null);
    setSuppressedItemTriggers({});
    setAiStatus({ state: "idle", message: null, failures: 0 });
    lastAutoSuppressedPromptIdRef.current = null;
    suppressedEditedPromptIdRef.current = null;
    prevPhaseRef.current = "";

    let cancelled = false;

    void (async () => {
      try {
        const roleView = await created.client.getView();
        if (cancelled) return;
        setFloor(roleView.replayFloor);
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
        if (restored) notifyUserStatus(`Loaded snapshot (Turn ${roleView.observed.turn}).`);
      } catch {
        if (!cancelled) {
          const msg = "Failed to initialize bound seat view.";
          setInitError(msg);
          setStatusMessage("");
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
      saveEpoch.current++;
      awaitingRelease.current = null;
      created.cancelQueuedSaves?.();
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

  const sessionKey = String(deploymentEpoch);
  const [hub, setHub] = useState<{ source: VisiblePrompt; prompt: VisiblePrompt } | null>(null);
  const live = playback.displayedObserved;
  useEffect(() => {
    if (!session || !live || screen !== "game") return;
    let current = true;
    void session.client.getRetainedPlaybackWindow?.().then(window => {
      if (!current) return;
      setHistory({ session, epoch: deploymentEpoch, view: live, window });
      setPlayback(prev => prev.historyCursor === null ? prev : seekPlaybackHistory(prev, window, prev.historyCursor));
    }).catch(() => { if (current) setHistory(null); });
    return () => { current = false; };
  }, [session, live, screen, deploymentEpoch]);

  const tier = catalog?.ruleset.tier;
  const hqMode = catalog?.ruleset.hqMode ?? "disabled";
  const snapshot = useMemo(() => retained && live && retained.baseObservation.viewerRole === live.viewerRole &&
    retained.baseObservation.scenarioId === live.scenarioId
    ? foldRetainedPlayback(retained, playback.historyCursor) : null, [retained, live, playback.historyCursor]);
  const province = tier === "province" ? snapshot : null;
  const observed = useMemo<PlaybackState["displayedObserved"]>(() => {
    if (!live || !snapshot) return live;
    if (playback.historyCursor === null) return province ? { ...live, province,
      itemRespondOptOutsByRole: province.itemRespondOptOutsByRole, playerTurnOrdinal: province.playerTurnOrdinal } : live;
    const { terminalOutcome: _terminal, undoStatus: _undo, ...base } = live;
    return { ...base, province: snapshot, planets: snapshot.planets as NonNullable<typeof live.planets>,
      ...(snapshot.terminalOutcome && { terminalOutcome: snapshot.terminalOutcome }),
      ...(live.turnContext && { turnContext: { ...live.turnContext, turn: snapshot.turn,
        activeTurnRole: snapshot.activeTurnRole, intelObjective: snapshot.intelObjective } }),
      ...(snapshot.eliminatedOperativesByRole && { eliminatedOperativeCountsByRole: snapshot.eliminatedOperativesByRole }),
      phase: snapshot.phase, turn: snapshot.turn, visiblePrompts: [], pendingDecisions: [] };
  }, [live, province, snapshot, playback.historyCursor]);
  const rawPrompt = observed?.visiblePrompts?.[0] ?? null;
  const activePrompt = hub?.source === rawPrompt ? hub.prompt : rawPrompt;
  async function onFocusHubTab(kind: DecisionKind) {
    if (!session || !rawPrompt || !playback.inputUnlocked || submittingRef.current) return false;
    if (!await session.client.focusHubTab?.(kind)) return false;
    const refreshed = (await session.client.getView()).observed.visiblePrompts?.[0];
    if (!refreshed || refreshed.promptId !== rawPrompt.promptId) return false;
    const prompt = effectivePrompt(refreshed, kind);
    if (!prompt) return false;
    setHub({ source: rawPrompt, prompt });
    setDrawerRejectionMessage(null);
    return true;
  }

  useEffect(() => {
    setDisclosure(null);
    if (live?.phase !== "game_over" || !session) return;
    if (autosaveEnabled.current) void slots.setUnfinishedSessionMarker(null).catch(() => {});
    let current = true;
    void session.playerSession?.getPostMatchDisclosure().then(result => {
      if (current && result?.authorized === true) setDisclosure(result);
    }).catch(() => {});
    return () => { current = false; };
  }, [session, live?.phase, deploymentEpoch, slots]);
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
  const activePresentation =
    activePrompt !== null ? getDecisionPresentation(activePrompt.kind) : null;
  const activeCopy = activePrompt !== null ? getDecisionCopy(activePrompt.kind,
    catalog ? { tier: catalog.ruleset.tier, variantFlags: catalog.ruleset.variantFlags } : undefined) : null;

  const deploymentRoster = useMemo(() => {
    if (!observed || !catalog || !activePrompt) return null;
    if (activePrompt.kind === "province.deployReinforcements") {
      if (!province) return null;
      const context = activePrompt.context;
      const eligible = context["eligibleUnitIds"];
      const stagingUnits = context["stagingUnits"] ?? province?.setupPool
        ?.filter(u => !Array.isArray(eligible) || eligible.includes(u.id))
        .map(u => ({ ...u, unitId: u.id, concealed: false }));
      return extractDeploymentRoster(observed, { ...activePrompt, context: { ...context, stagingUnits } }, catalog);
    }
    return isInteractiveDeploymentPrompt(activePrompt) ? extractDeploymentRoster(observed, activePrompt, catalog) : null;
  }, [activePrompt, observed, catalog, province]);

  const lastDeployKeyRef = useRef<string | null>(null);
  const sessionReadyRef = useRef(false);
  const draftPhase = useRef<string>("");
  const draftKey = deploymentRoster && activePrompt ? deploymentDraftKey(sessionKey, activePrompt) : null;
  useLayoutEffect(() => {
    if (draftKey && draftKey === lastDeployKeyRef.current && deploymentDraft)
      deploymentDrafts.current.set(draftKey, deploymentDraft);
  }, [deploymentDraft, draftKey]);
  useLayoutEffect(() => {
    if (!sessionReadyRef.current || !observed || !catalog) return;
    const drafts = deploymentDrafts.current;
    // Interrupt prompts can temporarily hide a parent hub. A new hub or phase retires it.
    if (activePrompt?.draftResumeKey || observed.phase === "game_over" ||
        (activePrompt && !activePrompt.draftResumeKey && observed.phase !== draftPhase.current)) {
      for (const key of drafts.keys()) {
        if (JSON.parse(key)[1] !== activePrompt?.draftResumeKey) drafts.delete(key);
      }
    }
    if (!draftKey || !deploymentRoster) {
      if (lastDeployKeyRef.current) {
        lastDeployKeyRef.current = null;
        setRightPanelOpenMobile(false);
        setRightTab(prev => prev === "deploy" ? "inspect" : prev);
      }
      return;
    }
    if (lastDeployKeyRef.current === draftKey) return;
    lastDeployKeyRef.current = draftKey;
    draftPhase.current = observed.phase;
    const prior = drafts.get(draftKey);
    let next = createInitialDeploymentDraft(deploymentRoster, catalog, observed);
    const invalid: string[] = [];
    if (prior) {
      for (const kind of ["unit", "operative"] as const) {
        const assignments = kind === "unit" ? prior.unitAssignments : prior.operativeAssignments;
        for (const [id, target] of Object.entries(assignments)) {
          const result = assignTokenToEnviron(next, deploymentRoster, observed, catalog, { kind, id }, target);
          if (result.accepted) next = result.draft;
          else invalid.push(id);
        }
      }
    }
    if (prior?.selectedToken) {
      const selected = prior.selectedToken;
      if (selected.kind === "unit" ? deploymentRoster.units.some(u => u.unitId === selected.id) :
          deploymentRoster.operatives.some(o => o.operativeId === selected.id))
        next = { ...next, selectedToken: selected };
    }
    if (invalid.length) notifyUserStatus("Review invalidated placements: " + invalid.join(", "), "warning");
    setDeploymentDraft(next);
    setDeploymentSubmitting(false);
    setRightTab("deploy");
  }, [draftKey, deploymentRoster, activePrompt, observed, catalog, notifyUserStatus]);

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
        uiAudio.play(observed.terminalOutcome?.winner === observed.viewerRole ? "victory" : "defeat");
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

  // The adapter selects across the primary and protected alternate autosaves.
  const newestId = hydrated ? slots.newestCompatibleAutosave() : null;
  const newest = saveSlots.find(m => m.slotId === newestId);
  const autosaveMetadata = newest && newest.role !== "unresolved" ? { ...newest, role: newest.role } : null;

  const cancelSaves = useCallback(() => {
    saveEpoch.current++;
    awaitingRelease.current = null;
    session?.cancelQueuedSaves?.();
  }, [session]);

  const saveSnapshot = useCallback(async (slotId: string, label: string,
    view: NonNullable<PlaybackState["latestObserved"]>, observationHandleId?: string) => {
    if (!effectivePersistence || !catalog || !hydrated) return;
    const epoch = saveEpoch.current;
    const metadata: SaveSlotMetadata = {
      slotId, label, campaignId: catalog.manifest.id, scenarioId: catalog.scenarioId,
      scenarioName: catalog.scenarioName, role: view.viewerRole, turn: view.turn,
      turnLimit: catalog.turnLimit, difficulty: aiDifficulty, aiPersonality,
      rulesetOverrides: { ...rulesetOverrides }, savedAtIso: new Date().toISOString(),
    };
    try {
      const snapshot = effectivePersistence.captureSlotSnapshot
        ? await effectivePersistence.captureSlotSnapshot(metadata)
        : { metadata, ...await effectivePersistence.exportOpaqueDownloadPayload() };
      if (epoch !== saveEpoch.current) return;
      if (!("payload" in snapshot)) throw new Error("Snapshot unavailable.");
      if (slotId === AUTOSAVE_SLOT_ID) {
        if (!autosaveEnabled.current) return;
        const id = await slots.autosave(snapshot.metadata, snapshot.payload);
        if (epoch === saveEpoch.current) await slots.setUnfinishedSessionMarker(id);
      } else {
        if (!observationHandleId) throw new Error("Missing slot observation.");
        await slots.saveManual(snapshot.metadata, snapshot.payload, observationHandleId);
        notifyUserStatus(`Saved to ${label}.`);
      }
      setStorageRecoveryMessage(null);
    } catch {
      if (epoch !== saveEpoch.current) return;
      setStorageRecoveryMessage("Unable to save. Check saved operations or export a backup.");
      notifyUserStatus("", "error", false);
    } finally {
      refreshSlots();
    }
  }, [effectivePersistence, catalog, hydrated, aiDifficulty, aiPersonality, rulesetOverrides, slots, notifyUserStatus, refreshSlots]);

  const performAutosave = useCallback(async (view: NonNullable<PlaybackState["latestObserved"]>) => {
    if (sessionMode === "live" && autosaveEnabled.current && view.phase !== "game_over")
      await saveSnapshot(AUTOSAVE_SLOT_ID, "Autosave", view);
  }, [sessionMode, saveSnapshot]);

  // A simultaneous submission has no public post-action view until release.
  useEffect(() => {
    const expected = awaitingRelease.current;
    if (!expected || !playback.latestView || !playback.latestObserved ||
        expected.revision === playback.latestView.revision) return;
    awaitingRelease.current = null;
    void performAutosave(playback.latestObserved);
  }, [playback.latestView, playback.latestObserved, performAutosave]);

  const handleSubmitAction = useCallback(
    async (action: GameAction): Promise<boolean> => {
      if (
        !playback.inputUnlocked || awaitingRelease.current !== null || submittingRef.current ||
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
          notifyUserStatus(msg, "error", !(drawerOpen && activePrompt !== null));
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
        deploymentDrafts.current.delete(deploymentDraftKey(sessionKey, { ...activePrompt, kind: action.kind }));
        if (deploymentRoster) lastDeployKeyRef.current = null;
        if ("awaitingPeer" in result) {
          awaitingRelease.current = playback.latestView;
          return true;
        }
        void performAutosave(result.observed);
        return true;
      } finally {
        submittingRef.current = false;
      }
    },
    [session, activePrompt, sessionKey, deploymentRoster, drawerOpen, playback.inputUnlocked, playback.latestView, playback.displayedObserved, playback.applied.length, notifyUserStatus, performAutosave],
  );

  const rewindButton = useRef<HTMLButtonElement>(null);
  const rewindAvailable = !!(session?.client.rewindPhase && playback.inputUnlocked && observed?.undoStatus?.phaseRewindAvailable);
  const rewindHint = rewindAvailable ? "Rewind to " + observed?.undoStatus?.phaseRewindTargetPhase :
    !playback.inputUnlocked ? "Resume live play first." : formatUndoBlockedTooltip(observed?.undoStatus?.phaseRewindBlockedReason);
  async function handleRewind() {
    if (!rewindAvailable || !session?.client.rewindPhase || !playback.latestView || submittingRef.current) return;
    submittingRef.current = true;
    try {
      const result = await session.client.rewindPhase(playback.latestView);
      if (result.ok) {
        setHub(null);
        deploymentDrafts.current.clear();
        setDeploymentEpoch(n => n + 1);
        setDrawerOpen(false);
        notifyUserStatus("Rewound to " + result.observed.phase + ".");
      } else notifyUserStatus(result.message, "warning");
    } finally {
      submittingRef.current = false;
      requestAnimationFrame(() => (rewindButton.current?.disabled ? actionBarRef.current : rewindButton.current)?.focus());
    }
  }

  const handleUndo = useCallback(async () => {
    if (!playback.inputUnlocked || submittingRef.current) return;
    if (session === null || playback.latestView === null) {
      return;
    }
    submittingRef.current = true;
    const result = await session.client.undo(playback.latestView as ViewVersion<Role>)
      .finally(() => { submittingRef.current = false; });
    if (!result.ok) {
      uiAudio.play("alert");
      notifyUserStatus(`Undo unavailable (${result.code}): ${result.message}`, "error", true);
    } else {
      uiAudio.play("select");
      notifyUserStatus("Undid last reversible step.", "info", true);
    }
  }, [session, playback.latestView, playback.inputUnlocked, notifyUserStatus]);

  useEffect(() => {
    if (observed === null) return;
    setSuppressedItemTriggers((prev) => pruneSuppressedTriggersForTurn(prev, observed.turn));
  }, [observed?.turn]);

  useEffect(() => {
    if (
      session === null ||
      observed === null ||
      activePrompt === null ||
      tier === "province" ||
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

  const quickKey = buildSaveStorageKey(sessionMode, scenarioId, seatRole);
  const deferredQuick = hydrated && screen === "game"
    ? slots.listDeferred().find(d => d.quick && d.id === quickKey) : undefined;
  const resolveQuick = (choice: "keep_local" | "use_fallback") => {
    const migration = deferredQuick?.fallbackMigrationId;
    if (migration) void changeSlot(() => slots.resolveQuickFallbackDeferred(quickKey, migration, choice));
  };
  const handleExportSave = async () => {
    const epoch = saveEpoch.current;
    try {
      const result = await effectivePersistence?.exportOpaqueDownloadPayload();
      if (epoch !== saveEpoch.current) return;
      if (!result?.ok) throw new Error();
      downloadSave(result.payload, `${campaign.manifest.id}-${scenarioId}-${seatRole}`);
      setStorageRecoveryMessage(null);
      notifyUserStatus("Exported save snapshot file.");
    } catch {
      if (epoch === saveEpoch.current) notifyUserStatus("Unable to export snapshot.", "error");
    }
  };

  const handleSave = async () => {
    const epoch = saveEpoch.current;
    try {
      if (!hydrated && startupPromiseRef.current !== null) {
        await startupPromiseRef.current;
      }
      if (epoch !== saveEpoch.current) return;
      const revision = slots.quickSaveRevision(quickKey);
      const result = await effectivePersistence?.exportOpaqueDownloadPayload();
      if (epoch !== saveEpoch.current) return;
      if (!result?.ok) throw new Error();
      await slots.writeQuick(quickKey, result.payload, revision);
      setStorageRecoveryMessage(null);
      notifyUserStatus("Saved snapshot.");
    } catch {
      if (epoch !== saveEpoch.current) return;
      notifyUserStatus("", "error", false);
      setStorageRecoveryMessage("Unable to save snapshot. Export a backup.");
    }
  };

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
      setFloor(roleView.replayFloor);
      setHistory(null);
      setDisclosure(null);
      setDebriefDismissed(false);
      deploymentDrafts.current.clear();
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

  const handleImportSaveText = useCallback(
    async (raw: string, verb: "Loaded" | "Imported" = "Imported") => {
      if (effectivePersistence === null) {
        notifyUserStatus("Import unavailable for this session.", "error", true);
        return;
      }
      cancelSaves();
      const result = await effectivePersistence.importOpaqueDownloadPayload(raw.trim());
      if (!result.ok) {
        notifyUserStatus(result.message, "error", true);
        return;
      }
      try {
        await refreshAfterRestore(verb);
      } catch {
        notifyUserStatus("Import failed: unable to refresh session state.", "error", true);
      }
    },
    [effectivePersistence, refreshAfterRestore, notifyUserStatus, cancelSaves],
  );

  const performQuickLoad = async () => {
    const raw = slots.readQuick(quickKey);
    if (!raw) return notifyUserStatus("No saved snapshot found.", "error");
    await handleImportSaveText(raw, "Loaded");
  };

  const handleLoad = async () => {
    if (!slots.readQuick(quickKey)) return notifyUserStatus("No saved snapshot found.", "error");
    if (screen === "game" && observed !== null) {
      setConfirmQuickLoadOpen(true);
      return;
    }
    await performQuickLoad();
  };

  function handleSaveToSlot(slotId: string, label: string, _overwrite: boolean, observationHandleId?: string) {
    if (observed) void saveSnapshot(slotId, label, observed, observationHandleId);
  }

  async function handleLoadFromSlot(slotId: string, chosenRole?: Role) {
    cancelSaves();
    const epoch = saveEpoch.current;
    let candidate: SeatSession | undefined;
    try {
      const publication = rows.find(row => row.slotId === slotId)?.publicationId;
      if (desktopBridge) await slots.reconcileDesktopSlot(slotId);
      const row = slots.listSlots().find(r => r.slotId === slotId);
      const meta = row?.metadata;
      if (!meta || row.localCorruptBlocked || row.reconciliationDeferred || row.versionRejected ||
          publication !== row.publicationId) throw new Error();
      const role = meta.role === "unresolved" ? chosenRole : meta.role;
      const raw = await slots.exportSlot(slotId);
      if (!role || !raw || epoch !== saveEpoch.current) throw new Error();
      const difficulty = parseAiDifficulty(meta.difficulty);
      const personality = (meta.aiPersonality ?? "balanced") as UiAiPersonality;
      const overrides = meta.rulesetOverrides ?? {};
      candidate = clientFactory({ mode: "live", role, scenarioId: meta.scenarioId, seed, presetId,
        aiDifficulty: difficulty, aiPersonality: personality, rulesetOverrides: overrides });
      const persistence = candidate.localPersistence ??
        (candidate.storage && createFixtureLocalPersistence(candidate.storage));
      const result = await persistence?.importOpaqueDownloadPayload(raw);
      if (!result?.ok) throw new Error();
      const loaded = await candidate.client.getView();
      if (loaded.observed.viewerRole !== role || loaded.catalog.scenarioId !== meta.scenarioId ||
          epoch !== saveEpoch.current) throw new Error();
      candidateSession.current = candidate;
      candidate = undefined;
      setScenarioId(meta.scenarioId);
      setSeatRole(role);
      setAiDifficulty(difficulty);
      setAiPersonality(personality);
      setRulesetOverrides(overrides);
      setSessionMode("live");
      setSavesOpen(false);
      setScreen("game");
      setSessionNonce(n => n + 1);
    } catch {
      if (epoch === saveEpoch.current) notifyUserStatus("Unable to load this save. Check its side and compatibility.", "error");
    } finally {
      candidate?.dispose?.();
      refreshSlots();
    }
  }

  async function changeSlot(work: () => Promise<unknown>) {
    try { await work(); }
    catch { notifyUserStatus("Save operation failed. Review the current slots and try again.", "warning"); }
    finally { refreshSlots(); }
  }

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
  const releasedOptOuts: SuppressedTriggerMap = Object.fromEntries(
    (province?.itemRespondOptOutsByRole?.[province.viewerRole] ?? []).map(id => [id, province?.turn ?? 0]));
  // DecisionDrawer owns the uncommitted Province checkbox.
  const effectiveOptOuts = tier === "province" ? releasedOptOuts : suppressedItemTriggers;
  const handleToggleSuppress = useCallback(
    (triggerId: string, suppressed: boolean) => {
      if (observed === null) return;
      if (activePrompt !== null) {
        suppressedEditedPromptIdRef.current = activePrompt.promptId;
      }
      if (tier === "province") return;
      setSuppressedItemTriggers((prev) =>
        setTriggerSuppressedForTurn(prev, triggerId, observed.turn, suppressed),
      );
    },
    [observed, activePrompt, tier],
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
    if (activePrompt?.kind === "province.deployReinforcements" && deploymentDraft) {
      const role = activePrompt.role;
      const setup = observed?.phase.startsWith("setup") ?? false;
      const ctx = activePrompt.context;
      const instanceId = ctx["instanceId"] ?? ctx["occurrenceId"];
      const deploymentKind = ctx["deploymentKind"] ??
        (ctx["occurrenceId"] ? "scheduled_reinforcement" :
          setup ? "staged_purchase" : deploymentSource);
      const baseDraft = {
        role,
        ...(typeof instanceId === "string" && { instanceId }),
        deploymentKind,
      };
      const tryBuild = (draft: Record<string, unknown>) =>
        activeLegal?.mode === "composed" ? activeLegal.builder.build(draft) : null;

      let built: GameAction | null = null;
      if (observed && catalog) {
        const eligibleIds = Array.isArray(ctx["eligibleUnitIds"])
          ? new Set(ctx["eligibleUnitIds"].filter((x): x is string => typeof x === "string"))
          : null;
        const poolUnits = (province?.setupPool ?? [])
          .filter((u) => !eligibleIds || eligibleIds.has(u.id))
          .map((u) => ({ id: u.id, templateId: u.templateId, environAffinity: u.environAffinity }));
        const units = poolUnits.length > 0
          ? poolUnits
          : (deploymentRoster?.units ?? []).map((u) => ({
              id: u.unitId,
              templateId: u.templateId,
              environAffinity: u.environAffinity as typeof poolUnits[number]["environAffinity"],
            }));
        const templates = new Map(catalog.units.map((t) => [t.id, resolveEffectiveUnitTemplate(t, "province")]));
        const allPlanets = catalog.systems.flatMap((s) => s.planets);
        const obsPlanetById = new Map((observed.planets ?? []).map((p) => [p.id, p]));
        const insurgentHasControlled = (observed.planets ?? []).some(
          (p) => p.controlState === "insurgent_controlled" || p.controlState === "rebellion",
        );
        const isOffMap = role === "insurgent" && (
          deploymentRoster?.entersFromSpace ||
          (setup && catalog.provinceSetup?.insurgentStartsOffMap !== false && !insurgentHasControlled)
        );
        const roster = province?.pendingOffMapRoster?.[role];

        if (units.length === 0 && deploymentKind === "personal_off_map_manifest") {
          built = tryBuild({ ...baseDraft, placements: [], personalEntryOrders: [] });
        } else if (isOffMap && units.length > 0) {
          const routes = catalog.systems
            .flatMap((s) => s.offMapEntryRoutes ?? [])
            .concat(catalog.entrySystems?.flatMap((s) => s.routes) ?? [])
            .filter((r) => !r.role || r.role === role);
          const allowDirectDescent = catalog.ruleset.corrections.allowDirectDescentFromInterplanetary !== false;
          const cargoCapacityFor = (t: ReturnType<typeof resolveEffectiveUnitTemplate>) => {
            if (!t.mobile || !t.spaceCapable || t.unitClass === "specialist_ambush" || t.environCombat < 1) return 0;
            return catalog.ruleset.corrections.cargoCapacityPolicy === "template_capacity"
              ? (t.transportCapacity ?? 0)
              : 1;
          };
          const carriers: { id: string; slots: number; ordinary: boolean; surfaceOk: boolean }[] = [];
          const cargo: string[] = [];
          for (const u of units) {
            const t = templates.get(u.templateId);
            if (!t) continue;
            if (t.mobile && t.spaceCapable) {
              carriers.push({
                id: u.id,
                slots: cargoCapacityFor(t),
                ordinary: t.unitClass !== "specialist_ambush",
                surfaceOk: unitCanOccupySurface(t),
              });
            } else if (!t.mobile && t.environCombat === 1 && t.spaceCombat === 0) {
              cargo.push(u.id);
            }
          }
          const cargoAssignments: { carrierUnitId: string; groundUnitId: string }[] = [];
          const remainingSlots = new Map(carriers.map((c) => [c.id, c.slots]));
          let allCargoAssigned = true;
          for (const gId of cargo) {
            const carrier = carriers.find((c) => (remainingSlots.get(c.id) ?? 0) > 0);
            if (!carrier) {
              allCargoAssigned = false;
              break;
            }
            remainingSlots.set(carrier.id, (remainingSlots.get(carrier.id) ?? 0) - 1);
            cargoAssignments.push({ carrierUnitId: carrier.id, groundUnitId: gId });
          }
          const hasOrdinaryCarrier = carriers.some((c) => c.ordinary);
          const escortOps = hasOrdinaryCarrier && roster ? [...roster.operativeIds] : [];
          const escortShips = hasOrdinaryCarrier && roster ? [...roster.transportIds] : [];
          if (carriers.length > 0 && allCargoAssigned) {
            outer: for (const route of routes) {
              for (const sys of catalog.systems) {
                if (!findShortestSpaceRoute(catalog.systems, route.entrySystemId, sys.id).reachable) continue;
                for (const pl of sys.planets) {
                  const destinations: Record<string, unknown>[] = [{ kind: "orbit", planetId: pl.id }];
                  if (allowDirectDescent && carriers.every((c) => c.surfaceOk)) {
                    for (const env of pl.environs) {
                      destinations.push({ kind: "environ", planetId: pl.id, environId: env.id });
                    }
                  }
                  for (const dest of destinations) {
                    const candidate = tryBuild({
                      ...baseDraft,
                      placements: [{
                        unitIds: units.map((u) => u.id),
                        destination: {
                          kind: "off_map_entry",
                          entryRouteId: route.routeId,
                          entrySystemId: route.entrySystemId,
                          targetSystemId: sys.id,
                          targetPlanetId: pl.id,
                          destination: dest,
                          ...(escortOps.length > 0 ? { escortOperativeIds: escortOps } : {}),
                          ...(escortShips.length > 0 ? { escortTransportIds: escortShips } : {}),
                          ...(cargoAssignments.length > 0 ? { cargoAssignments } : {}),
                        },
                      }],
                    });
                    if (candidate) {
                      built = candidate;
                      break outer;
                    }
                  }
                }
              }
            }
          }
        } else if (units.length > 0) {
          const stackingUnits: { id: string; role: Role; status: string; environId: string | null; unitClass?: string; loadedGroundUnitIds?: readonly string[] }[] = [];
          for (const pl of observed.planets ?? []) {
            for (const env of pl.environs) {
              for (const entry of env.military) {
                if (entry.kind !== "revealed_unit") continue;
                const tpl = templates.get(entry.templateId);
                stackingUnits.push({
                  id: entry.unitId,
                  role: entry.role,
                  status: entry.status ?? "on_map",
                  environId: env.id,
                  ...(tpl?.unitClass !== undefined ? { unitClass: tpl.unitClass } : {}),
                  ...(entry.loadedGroundUnitIds !== undefined ? { loadedGroundUnitIds: entry.loadedGroundUnitIds } : {}),
                });
              }
            }
          }
          const initialFreeSlots = new Map<string, number>();
          for (const pl of allPlanets) {
            for (const env of pl.environs) {
              initialFreeSlots.set(env.id, env.size - computeEnvironStackingUsage(stackingUnits, env.id, role));
            }
          }
          const homes = new Set(Object.values(catalog.populationHomeworlds ?? {}).flat());
          const hqSiteIds = new Set<string>();
          const needsHqSite = setup && role === "hegemony" && catalog.ruleset.hqMode !== "disabled";
          if (needsHqSite) {
            for (const sys of catalog.systems) {
              if (sys.hqForbidden) continue;
              for (const pl of sys.planets) {
                if (homes.has(pl.id)) continue;
                const obsPl = obsPlanetById.get(pl.id);
                for (const env of pl.environs) {
                  if (env.isHqEligible === false) continue;
                  const obsEnv = obsPl?.environs.find((e) => e.id === env.id);
                  if (!obsEnv?.military.some((m) => m.role === "hegemony")) hqSiteIds.add(env.id);
                }
              }
            }
          }
          const eligiblePlanets = allPlanets.filter((p) => {
            const obs = obsPlanetById.get(p.id);
            if (!obs) return true;
            if (setup) {
              return obs.controlState === `${role}_controlled` ||
                (role === "insurgent" && obs.controlState === "rebellion") ||
                (role === "insurgent" && !insurgentHasControlled &&
                  catalog.provinceSetup?.insurgentZeroControlledStartPolicy === "designated_planets" &&
                  (catalog.provinceSetup.startingInsurgentDeploymentPlanetIds?.includes(p.id) ?? false));
            }
            return obs.actualController === role && Boolean(
              p.isProvincialCapital || p.isCentralGovernmentSeat ||
              catalog.provinces?.some((a) => a.capitalPlanetId === p.id),
            );
          });
          const canUseOrbit = catalog.ruleset.purchaseDeploymentMode !== "surface_only";
          const unitOptions = (u: typeof units[number]) => {
            const t = templates.get(u.templateId);
            const affinity = u.environAffinity ?? t?.environAffinity;
            const needsStar = Boolean(
              setup && role === "insurgent" && deploymentKind === "staged_purchase" &&
              ctx["isFixedStartingBatch"] !== true && t && t.spaceCombat === 3 &&
              (t.environCombat === 2 || t.environCombat === 4),
            );
            const surface: string[] = [];
            const orbit: string[] = [];
            for (const p of eligiblePlanets) {
              const matching = p.environs.filter((e) =>
                (!needsStar || e.resourceStarred) &&
                (!affinity || affinity === e.environType) &&
                (!t || templateSupportsEnvironType(t, e.environType)),
              );
              if (!t || unitCanOccupySurface(t)) {
                for (const e of matching) surface.push(e.id);
              }
              if (canUseOrbit && t && t.mobile && t.spaceCapable && (!needsStar || matching.length > 0)) {
                orbit.push(p.id);
              }
            }
            return { t, surface, orbit };
          };
          const attemptPlacement = (ordered: typeof units, preferDraft: boolean) => {
            const free = new Map(initialFreeSlots);
            const remainingHq = new Set(hqSiteIds);
            const placements: { unitIds: string[]; destination: Record<string, unknown> }[] = [];
            for (const u of ordered) {
              const { t, surface, orbit } = unitOptions(u);
              const ordinarySurface = !t || t.unitClass !== "specialist_ambush";
              const canPlaceSurface = (envId: string) =>
                surface.includes(envId) &&
                (!ordinarySurface || (free.get(envId) ?? 0) > 0) &&
                (!needsHqSite || !remainingHq.has(envId) || remainingHq.size > 1);
              const draftedEnv = preferDraft ? deploymentDraft.unitAssignments[u.id] : undefined;
              let dest: Record<string, unknown> | null = null;
              if (draftedEnv && canPlaceSurface(draftedEnv)) {
                dest = { kind: "environ", environId: draftedEnv };
              } else {
                const openSurface = surface.find(canPlaceSurface);
                if (openSurface) {
                  dest = { kind: "environ", environId: openSurface };
                } else if (orbit.length > 0) {
                  dest = { kind: "orbit", planetId: orbit[0]! };
                }
              }
              if (!dest) return null;
              if (dest["kind"] === "environ") {
                const envId = dest["environId"] as string;
                if (ordinarySurface) free.set(envId, (free.get(envId) ?? 0) - 1);
                remainingHq.delete(envId);
              }
              placements.push({ unitIds: [u.id], destination: dest });
            }
            return tryBuild({ ...baseDraft, placements });
          };
          built = attemptPlacement(units, true);
          if (!built) {
            const constrained = [...units].sort((a, b) => {
              const oa = unitOptions(a), ob = unitOptions(b);
              return (oa.surface.length + oa.orbit.length) - (ob.surface.length + ob.orbit.length);
            });
            built = attemptPlacement(constrained, false);
          }
        }
      }
      if (!built) {
        built = tryBuild({
          ...baseDraft,
          placements: Object.entries(deploymentDraft.unitAssignments).map(([id, environId]) =>
            ({ unitIds: [id], destination: { kind: "environ", environId } })),
        });
      }
      if (!built) {
        setDeploymentSubmitting(false);
        notifyUserStatus("Review reinforcement destinations.", "warning");
      } else void handleSubmitAction(built).finally(() => setDeploymentSubmitting(false));
      return;
    }
    void handleSubmitAction(reviewPossessions
      ? { ...action, payload: { ...action.payload, reviewPossessions: true } }
      : action).finally(() => {
      setDeploymentSubmitting(false);
    });
  }, [deploymentCommitState, playback.inputUnlocked, deploymentSubmitting, handleSubmitAction, activePrompt, deploymentDraft, activeLegal, notifyUserStatus, deploymentSource, observed, catalog, province, deploymentRoster]);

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

  function togglePause() {
    setPlayback(prev => pausePlayback(prev, !prev.paused));
  }
  function skipPlayback() {
    setPlayback(prev => skipAllPlaybackBeats(pausePlayback(prev, false), catalogRef.current));
  }
  function stepForward() {
    setPlayback(prev => {
      if (retained && prev.historyCursor !== null)
        return seekPlaybackHistory(prev, retained, prev.historyCursor + 1);
      return pausePlayback(advancePlaybackBeat(pausePlayback(prev, false), catalogRef.current), true);
    });
  }
  function replayLastBeat() {
    if (!retained) return;
    const seq = playback.applied.at(-1)?.seq;
    const cursor = seq === undefined ? null : playbackCursorForBeat(retained, seq);
    setPlayback(prev => seekPlaybackHistory(prev, retained, (cursor ?? retained.latestObsSeq) - 1));
  }
  function openPanel(tab: RightPanelTab) {
    panelTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setRightTab(tab);
    if (window.matchMedia("(max-width: 1279px)").matches) setRightPanelOpenMobile(true);
    else requestAnimationFrame(() => document.getElementById("inspector-" + tab)?.focus());
  }
  function openOrder(target: "search" | "move") {
    if (!activePrompt || !playback.inputUnlocked) return;
    const available = activePrompt.context["availableKinds"];
    const match = (kind: string) => target === "search" ? kind.startsWith("search.") || kind === "hq.sweep" :
      kind.endsWith(".move") || kind === "ops.begin_movement" || kind === "landing.surfaceMove";
    const kind = Array.isArray(available) && ALL_DECISION_KINDS.find(k => available.includes(k) && match(k));
    if (kind) void onFocusHubTab(kind);
    else if (!match(activePrompt.kind)) return notifyUserStatus("No matching orders are available.");
    setDrawerOpen(true);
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
    handleUndo, handleRewind, openOrder, rewindAvailable,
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
    handleUndo, handleRewind, openOrder, rewindAvailable,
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
      const matches = (action: keyof ShortcutMap) => matchesShortcut(e, st.shortcuts[action]);
      if (matches("toggleView")) setViewMode(prev => prev === "map" ? "list" : "map");
      else if (matches("openLog")) openPanel("log");
      else if (matches("openInspect")) openPanel("inspect");
      else if (matches("openRoster")) openPanel("roster");
      else if (matches("openSearch")) st.openOrder("search");
      else if (matches("openMove")) st.openOrder("move");
      else if (matches("resetZoom")) {
        document.querySelector<HTMLButtonElement>('[aria-label="Reset zoom"]')?.click();
        document.querySelector<HTMLButtonElement>('[aria-label="Province map zoom controls"] button:nth-of-type(3)')?.click();
      } else if (matches("togglePause")) togglePause();
      else if (matches("openDecision") && st.activePrompt && st.inputUnlocked) {
        if (st.drawerOpen && st.canDock) setDrawerOpen(false);
        else st.reviewOrders();
      } else if (matches("undo") && st.undoAvailable && st.inputUnlocked) void st.handleUndo();
      else if (matches("rewindPhase") && st.rewindAvailable) void st.handleRewind();
      else if (matches("skipPlayback")) skipPlayback();
      else if (matches("openHelp")) {
        if (BUNDLED_IS_PRODUCT_CAMPAIGN && !initial.showDevChrome) {
          setCodexInitialTab("rules");
          setCodexOpen(true);
        } else {
          setHelpOpen(true);
        }
      } else return;
      e.preventDefault();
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

  // FieldLog and drawer descendants do not all expose a verbosity prop
  // through their parent. Scope the preference to secondary announcements.
  useLayoutEffect(() => {
    const root = shell.current;
    if (!root || announcementVerbosity === "standard") return;
    const attr = announcementVerbosity === "essential" ? "aria-live" : "aria-atomic";
    const previous = new Map<Element, string | null>();
    const update = () => {
      for (const node of root.querySelectorAll(
        ':is(.sp-drawer,.sp-right-panel,.sp-launch-modal) [aria-live="polite"], .sp-manual-count, .sp-manual-empty, .sp-drawer [role="status"]',
      )) {
        if (!previous.has(node)) previous.set(node, node.getAttribute(attr));
        node.setAttribute(attr, announcementVerbosity === "essential" ? "off" : "true");
      }
      for (const node of previous.keys()) if (!root.contains(node)) previous.delete(node);
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      for (const [node, value] of previous) {
        if (value === null) node.removeAttribute(attr);
        else node.setAttribute(attr, value);
      }
    };
  }, [announcementVerbosity, screen, !!observed, initError]);

  const sharedModals = (
    <>
      <ConfirmDialog
        open={screen === "home" && resumeMarker !== null}
        title="Resume unfinished operation?"
        message="A previous operation has an autosave on this device."
        confirmLabel="Resume" cancelLabel="Dismiss"
        onConfirm={() => {
          setResumeMarker(null);
          void changeSlot(async () => {
            const current = await slots.revalidateResume();
            if (!current || current.publicationId !== resumeMarker?.publicationId ||
                current.slotId !== resumeMarker.slotId) throw new Error();
            await handleLoadFromSlot(current.slotId);
          });
        }}
        onCancel={() => {
          setResumeMarker(null);
          if (slots.getUnfinishedSessionMarker()?.publicationId === resumeMarker?.publicationId)
            void changeSlot(() => slots.setUnfinishedSessionMarker(null));
        }}
      />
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
        canSaveCurrent={hydrated && screen === "game" && sessionMode === "live" && effectivePersistence !== null}
        slots={saveSlots}
        rows={rows}
        captureHandle={id => slots.captureHandle(id)}
        recovered={slots.listRecoveredSaves()}
        onExportRecovered={id => void changeSlot(async () => downloadSave(slots.exportRecoveredSave(id), "recovered"))}
        onExportSlot={id => void changeSlot(async () => downloadSave(await slots.exportSlot(id), id))}
        onDiscardRecovered={(id, confirmed) => void changeSlot(() => slots.discardRecoveredSave(id, confirmed))}
        onRetryRecovered={id => {
          const empty = MANUAL_SLOT_IDS.find(key => !rows.some(r => r.slotId === key && !r.deleted));
          if (!empty) return notifyUserStatus("Free a manual slot before retrying.", "warning");
          void changeSlot(() => slots.retryRecoveredSave(id, empty, slots.captureHandle(empty)));
        }}
        onRestore={(id, handle) => handle && void changeSlot(() => slots.restoreCorruptLocalFromDesktop(id, handle))}
        onResolve={(id, choice, handle) => {
          if (!handle) return;
          const migration = slots.listDeferred().find(d => d.id === id && !d.quick)?.fallbackMigrationId;
          if (migration) void changeSlot(() => slots.resolveFallbackDeferred(id, migration,
            choice === "keep_local" ? choice : "use_fallback"));
          else void changeSlot(() => slots.resolveDeferred(id, choice, handle));
        }}
        onSaveToSlot={handleSaveToSlot}
        onLoadFromSlot={handleLoadFromSlot}
        onDeleteSlot={(id, handle) => handle && void changeSlot(() => slots.deleteSlot(id, handle))}
        onExportFile={() => void handleExportSave()}
        onTriggerImportFile={() => importFileInputRef.current?.click()}
        onClose={() => setSavesOpen(false)}
      />

      <SettingsModal
        open={settingsOpen}
        reducedMotion={reducedMotion}
        announcementVerbosity={announcementVerbosity}
        onToggleReducedMotion={setReducedMotion}
        onChangeAnnouncementVerbosity={setAnnouncementVerbosity}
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
        open={confirmQuickLoadOpen}
        title="Load Quick Save?"
        message="Loading the quick save will replace your current in-progress operation."
        confirmLabel="Load Save"
        cancelLabel="Cancel"
        onConfirm={() => {
          setConfirmQuickLoadOpen(false);
          void performQuickLoad();
        }}
        onCancel={() => setConfirmQuickLoadOpen(false)}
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
              void handleLoadFromSlot(autosaveMetadata.slotId);
            }
          }}
          onNewOperation={() => { setSetupDraft(null); setSetupOpen(true); }}
          onLoadOperation={() => {
            refreshSlots();
            setSavesOpen(true);
          }}
          onOpenCodex={() => {
            setCodexInitialTab("rules");
            setCodexOpen(true);
          }}
          onOpenSettings={() => setSettingsOpen(true)}
          {...(desktopBridge?.quit ? { onQuitDesktop: () => void desktopBridge.quit() } : {})}
        />
        {toast}
        {sharedModals}
      </Artwork.Provider>
    );
  }

  if (observed === null || catalog === null || initError !== null) {
    return (
      <main class="sp-shell" style="padding:24px;gap:12px;">
        <div
          class="sr-only"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="aria-live-region"
        >
          {initError ? "" : statusMessage}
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
    session?.queries ? session.queries.explainVictory(observed, catalog) : explainVictory(observed, catalog);
  const vpInfo =
    liveVictoryPreview !== null && liveVictoryPreview.kind === "exact"
      ? {
          vp: liveVictoryPreview.value.insurgentVp,
          threshold: liveVictoryPreview.value.vpThreshold,
        }
      : null;
  const briefing = BUNDLED_SCENARIO_SUMMARIES.find((s) => s.id === catalog.scenarioId)?.briefing;
  const seatObjective = observed.viewerRole === "hegemony"
    ? briefing?.hegemonyObjective
    : briefing?.insurgentObjective;
  const scoringRule = !vpInfo ? "Victory preview unavailable." : `At the turn limit, Insurgent wins with ${vpInfo.threshold} VP or more. Hegemony wins below that threshold. Instant victory can end play earlier.`;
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
    observed.phase === "game_over" && vpInfo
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
    catalog.ruleset.tier === "star_system" &&
    ((observed.planets?.some((p) =>
      p.environs.some((e) =>
        e.operatives.some((o) => o.role === "insurgent" && (o.ownedPossessionIds?.length ?? 0) > 0),
      ),
    ) ?? false) || catalog.possessions.length > 0);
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
      ref={shell}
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
        {statusToast && statusToast.tone !== "info" ? "" : statusMessage}
      </div>

      <div
        class="sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="aria-beat-region"
      >
        {announcementVerbosity !== "essential" && !playbackPaused && beatAnnouncement}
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
              badge: vpInfo ? `${vpInfo.vp}/${vpInfo.threshold} VP` : "VP unavailable",
              body: scoringRule,
              ...(seatObjective ? { details: [seatObjective] } : {}),
            }}
            enabled={tooltipsEnabled && !objectivesOpen}
          >
            <button ref={vpButton} class="sp-pill sp-pill-vp" data-testid="vp-tracker" type="button"
              aria-expanded={objectivesOpen} aria-controls="sp-objectives"
              onClick={() => { setObjectivesOpen(prev => !prev); setMoreOpen(false); }}
              onKeyDown={e => { if (e.key === "Escape") setObjectivesOpen(false); }}>
              {vpInfo ? `Insurgent VP ${vpInfo.vp}/${vpInfo.threshold}` : "VP unavailable"}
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
            disabled={!playback.inputUnlocked || !observed.undoStatus?.available}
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
          <button type="button" ref={rewindButton} disabled={!rewindAvailable} title={rewindHint}
            aria-describedby="rewind-hint" onClick={() => void handleRewind()}>
            Rewind Phase{rewindAvailable && " · " + observed.undoStatus?.phaseRewindTargetPhase}
          </button>
          <span id="rewind-hint" class="sr-only">{rewindHint}</span>

          {BUNDLED_IS_PRODUCT_CAMPAIGN && !initial.showDevChrome ? (
            <>
              <button type="button" class="sp-more" aria-expanded={moreOpen}
                onClick={() => { setMoreOpen(prev => !prev); setObjectivesOpen(false); }}>
                {moreOpen ? "Less ▴" : "More ▾"}
              </button>
              <button
                type="button"
                onClick={() => {
                  refreshSlots();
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

        <TurnSequence tier={tier} catalog={catalog} hqMode={hqMode} turnSlot={province?.turnSlot === 2 ? 2 : 1}
          allowStationaryOrbitalInterception={catalog.ruleset.allowStationaryOrbitalInterception} observed={observed} prompt={activePrompt} tooltips={tooltipsEnabled} />
      </nav>

      {objectivesOpen && vpInfo && (
        <Objectives victoryExplanation={liveVictoryPreview?.kind === "exact" ? liveVictoryPreview.value : undefined} observed={observed} catalog={catalog} score={vpInfo}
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
              <>
              {province && <ProvinceMap observed={province} catalog={catalog}
                selectedSystemId={catalog.systems.find(s => s.planets.some(p => p.id === selectedPlanetId))?.id}
                onSelectSystem={id => {
                  const planet = catalog.systems.find(s => s.id === id)?.planets[0];
                  if (planet) setSelectedPlanetId(planet.id);
                }}
                onSelectOrbit={id => { setSelectedPlanetId(id); setSelectedEnvironId(""); }}
                waypointSystemIds={waypoints}
                onToggleWaypoint={id => setWaypoints(prev => prev.includes(id) ? prev.filter(w => w !== id) : [...prev, id])}
                onClearWaypoints={() => setWaypoints([])} />}
              {province?.orbits?.[selectedPlanetId] && <OrbitBoxCard planetId={selectedPlanetId}
                orbit={province.orbits[selectedPlanetId]} planet={province.planets.find(p => p.id === selectedPlanetId)}
                catalog={catalog} onInspectStack={() => openPanel("inspect")} />}
              <StarSystemMap
                selectedLocation={province && !selectedEnvironId ? { kind: "orbit", planetId: selectedPlanetId } : null}
                onSelectLocation={location => { if (location.kind === "orbit") { setSelectedPlanetId(location.planetId); setSelectedEnvironId(""); } }}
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
              </>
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
          hqIntelSlot={province && hqMode !== "disabled" ? <HqIntelPanel observed={province} catalog={catalog}
            archivedHqFacts={province.archivedHqFacts}
            events={retained?.v2Deltas.filter(e => e.seq <= province.obsSeq) ?? []} /> : null}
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
              <>
              {activePrompt?.kind === "province.deployReinforcements" && !observed.phase.startsWith("setup") &&
                <label>Reinforcement source
                  <select value={deploymentSource} onChange={e => setDeploymentSource(
                    e.currentTarget.value === "scheduled_reinforcement" ? "scheduled_reinforcement" : "staged_purchase")}>
                    <option value="staged_purchase">Purchased forces</option>
                    <option value="scheduled_reinforcement">Scheduled reinforcements</option>
                  </select>
                </label>}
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
              </>
            ) : null
          }
        />
        <DecisionDrawer
          sessionKey={sessionKey}
          onFocusHubTab={onFocusHubTab}
          provinceBoardRenderer={ctx => province && provinceBoardRenderer(ctx, province, selectedPlanetId,
            selectedEnvironId, message => notifyUserStatus(message, "warning"), () => {
              setDrawerOpen(false);
              openPanel("deploy");
            })}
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
          suppressedItemTriggers={effectiveOptOuts}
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
          announcementVerbosity={announcementVerbosity === "essential" ? "minimal" :
            announcementVerbosity === "detailed" ? "verbose" : "standard"}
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

      {aiStatus.state === "running" && (aiStatus.message === "Save queued" || aiStatus.message === "Conceding...") &&
        <div role="status" class="sp-alert-banner">{aiStatus.message}</div>}
      {aiStatus.state === "failed" && (
        <div
          class="sp-alert-banner"
          role="alert"
          data-testid="ai-failure-banner"
          style="margin:0 12px;align-items:center;justify-content:space-between;flex-wrap:wrap;"
        >
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="sp-alert-icon" aria-hidden="true">!</span>
            <span>{sessionMode === "live" ? "The opponent can't continue right now." : aiStatus.message}</span>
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

      {deferredQuick?.fallbackMigrationId && (
        <section class="sp-alert-banner" aria-label="Resolve quick save">
          <span>Two quick saves are available for this operation.</span>
          <button type="button" onClick={() => resolveQuick("keep_local")}>Keep local</button>
          <button type="button" onClick={() => resolveQuick("use_fallback")}>Use recovered save</button>
        </section>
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

      {toast}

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
          {retained && retained.replayFloorObsSeq > 0 && <span>{formatRetainedHistory(retained)}</span>}
          <button type="button" onClick={togglePause}>{playbackPaused ? "Resume" : "Pause"}</button>
          {playbackPaused && <button type="button" onClick={stepForward}
            disabled={playback.historyCursor === null ? !playback.queue.length :
              playback.historyCursor === retained?.latestObsSeq}>Step Forward</button>}
          {retained && <button type="button" onClick={replayLastBeat}
            disabled={retained.latestObsSeq <= retained.replayFloorObsSeq}>Replay Last Beat</button>}
          {playback.queue.length > 0 && <button type="button" onClick={skipPlayback}>Skip Beats</button>}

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
          disclosure={disclosure}
          replayFloorObsSeq={retained?.replayFloorObsSeq ?? floor?.obsSeq ?? 0}
          replayFloorTurn={retained?.replayFloorTurn ?? floor?.turn ?? observed.turn}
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
