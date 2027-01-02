import { isInteractiveDeploymentPrompt, provinceStacks } from "../../view-model/deployment.js";
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { resolveCharacterDef, resolveCharacterDefById } from "../../../core/character-resolve.js";
import type {
  DecisionKind,
  EventLogEntry,
  GameAction,
  ObservedState,
  PublicCatalog,
  VisiblePrompt,
} from "../../../core/client.js";
import type { ObservedStateV2 } from "../../../core/observation.js";
import type { LegalActionSet } from "../../../rules/legal/types.js";
import type { RulesQuerySet } from "../../../rules/queries/types.js";
import type { PlaybackLogEntry } from "../../view-model/playback.js";
import {
  getDecisionCopy,
  getDecisionPresentation,
} from "../../view-model/decision-presentation.js";
import {
  attachDeclaredItemsToAction,
  attachDeclaredItemsToDraft,
  buildLiveOddsCard,
  createEmptyComposedDraftState,
  deploymentLocations,
  filterEligibleSelectedItems,
  formatComposedOptionLabel,
  formatLegalActionLabel,
  isTriggerSuppressedForTurn,
  listEligibleDrawerItemIds,
  previewLiveDomino,
  readDeclaredItemIds,
  resetComposedDraft,
  resolveCommitButtonLabel,
  resolveComposedBuilder,
  resolveItemRespondTriggerKey,
  selectComposedOption,
  stepBackComposedDraft,
  type ComposedDraftState,
  type DeclarationOptions,
  type SuppressedTriggerMap,
} from "../../view-model/live-decision.js";
import {
  buildUnavailablePreviewCard,
  buildOddsCardFromContinueMission,
  buildOddsCardFromDetection,
  buildOddsCardFromItemUse,
  buildOddsCardFromOperativeCombat,
  formatOrderedShieldMath,
  formatStartRebellionAssignmentHint,
  type OddsCardModel,
} from "../../view-model/odds-card.js";
import { buildDecisionHint, buildPossessionTooltip } from "../../view-model/rules-glossary.js";
import { orderGuide, orderInstruction, orderOptionLabel, requiresLanding } from "../../view-model/order-guide.js";
import {
  forecastDestinationMissions,
  formatMissionOptionSummary,
} from "../../view-model/mission-dossier.js";
import { GearBoard, MissionSummary, MissionTeam, StackBoard, BoardingParty } from "./AssignmentBoards.js";
import { CombatStage, isCombatStagePrompt } from "./CombatStage.js";
import {
  DrawnCardBanner,
  MissionConsole, MissionReferenceGuide, MissionSteps, continueDetail, eventChoiceLabel, missionReview,
} from "./MissionConsole.js";
import {
  DestinationMissionForecastCard,
  LandingManifest,
  MoverSelector,
  extractMovingOperativeIds,
  moveDestinationDetail,
  moverForRoute,
  type MoverInfo,
} from "./MovementBoard.js";
import type { MoveTarget } from "./MoveTargets.js";
import { dragSource, dropTarget } from "./drag.js";
import { OddsCard } from "./OddsCard.js";
import { Tooltip } from "./Tooltip.js";
import { useModalFocusTrap } from "./useModalFocusTrap.js";

export interface ProvinceBoardRenderContext {
  readonly prompt: VisiblePrompt;
  readonly observed: ObservedState;
  readonly catalog: PublicCatalog;
  readonly legal: LegalActionSet | null;
  readonly queries: RulesQuerySet | null;
  readonly draft: Readonly<Record<string, unknown>>;
  readonly locked: boolean;
  readonly assetMap: Readonly<Record<string, string>>;
  readonly tooltipsEnabled: boolean;
  readonly selectedItems: readonly string[];
  readonly onSelectOption: (optionId: string, label: string, data: Readonly<Record<string, unknown>>) => void;
  readonly onSubmitAction: (action: GameAction) => Promise<boolean> | boolean | void;
}

export interface DecisionDrawerProps {
  readonly open: boolean;
  readonly docked?: boolean;
  readonly sessionKey?: string;
  readonly onFocusHubTab?: (kind: DecisionKind) => Promise<boolean> | boolean | void;
  readonly provinceBoardRenderer?: (ctx: ProvinceBoardRenderContext) => ComponentChildren;
  readonly onMoveTargets?: (targets: readonly MoveTarget[]) => void;
  readonly onOpenPanelTab?: (tab: "inspect" | "roster" | "log") => void;
  readonly prompt: VisiblePrompt | null;
  readonly observed: ObservedState;
  readonly catalog: PublicCatalog;
  readonly legal?: LegalActionSet | null;
  readonly queries?: RulesQuerySet | null;
  readonly inputUnlocked: boolean;
  readonly suppressedItemTriggers: SuppressedTriggerMap;
  readonly onToggleSuppressItemTrigger: (triggerId: string, suppressed: boolean) => void;
  readonly onSubmitAction: (action: GameAction) => Promise<boolean> | boolean | void;
  readonly onClose: () => void;
  readonly returnFocusEl: HTMLElement | null;
  readonly fallbackFocusEl?: HTMLElement | null;
  readonly rejectionMessage?: string | null;
  readonly assetMap?: Readonly<Record<string, string>>;
  readonly tooltipsEnabled?: boolean;
  readonly playbackLog?: readonly PlaybackLogEntry[];
  readonly seededEvents?: readonly EventLogEntry[];
}

export function buildDrawerDraftKey(
  sessionKey: string,
  prompt: Pick<VisiblePrompt, "promptId" | "draftResumeKey" | "kind"> | null,
): string {
  if (!prompt) return `${sessionKey}::none`;
  return `${sessionKey}::${prompt.draftResumeKey ?? prompt.promptId}::${prompt.kind}`;
}

interface DrawerDraftBucket {
  readonly composedState: ComposedDraftState;
  readonly selectedEnumeratedIdx: number;
  readonly selectedItems: readonly string[];
  readonly declaredItemModes: Readonly<Record<string, string>>;
  readonly breakOff: "none" | "inactive_only" | "all";
  readonly selectedMover: string | null;
  readonly moverKindFilter: "all" | "transport" | "foot" | "military";
  readonly pendingTeam: readonly string[];
  readonly inspectedMissionIdx: number | null;
  readonly itemsByAssignmentIndex: Readonly<Record<number, readonly string[]>>;
}

function buildFixturePreviewModelForPrompt(
  prompt: VisiblePrompt,
  selectedItems: readonly string[],
  commitLabel: string,
  continueScenarioVariant:
    "unlock_draws" | "unlock_no_draws" | "short_no_unlocker" | "short_with_unlocker",
): OddsCardModel {
  if (prompt.kind === "missions.bankOrContinue") {
    const scenarioParams =
      continueScenarioVariant === "unlock_draws"
        ? {
            stepsToUnrest: 1,
            bankedShift: 1,
            otherUnlockersRemaining: false,
            drawsRemainingForRebellion: 2,
          }
        : continueScenarioVariant === "unlock_no_draws"
          ? {
              stepsToUnrest: 1,
              bankedShift: 1,
              otherUnlockersRemaining: false,
              drawsRemainingForRebellion: 0,
            }
          : continueScenarioVariant === "short_no_unlocker"
            ? {
                stepsToUnrest: 2,
                bankedShift: 1,
                otherUnlockersRemaining: false,
                drawsRemainingForRebellion: 2,
              }
            : {
                stepsToUnrest: 2,
                bankedShift: 1,
                otherUnlockersRemaining: true,
                drawsRemainingForRebellion: 2,
              };

    return buildOddsCardFromContinueMission(
      {
        kind: "exact",
        value: {
          missionCode: "D",
          ...scenarioParams,
          summaryNote: formatStartRebellionAssignmentHint(scenarioParams.stepsToUnrest),
        },
      },
      commitLabel,
    );
  }

  if (prompt.kind === "opcombat.engage" || prompt.kind === "opcombat.posture") {
    const hasShield = selectedItems.includes("item_personal_shield");
    const shieldMath = formatOrderedShieldMath(3, hasShield ? 1 : 0, true);
    return buildOddsCardFromOperativeCombat(
      {
        kind: "exact",
        value: {
          mode: "firefight",
          objective: "capture",
          orderedShieldMath: shieldMath,
          attackerWoundRange: [0, hasShield ? 4 : 6],
          defenderWoundRange: [0, 4],
          captureProbability: { numerator: 2, denominator: 6 },
          breakdown: {
            title: "Operative Combat Round",
            baseLabel: "Combat Differential +1",
            terms: [
              { label: "Capture Objective", delta: "-2 cols" },
              ...(hasShield
                ? [
                    {
                      label: "Personal Deflector Shield",
                      delta: "-1 wound before firefight 2x",
                      privateToViewer: true,
                    },
                  ]
                : []),
            ],
            finalColumnOrTarget: "Col -1 (Firefight · Capture)",
            notes: [],
          },
        },
      },
      commitLabel,
    );
  }

  if (prompt.kind === "item.respond") {
    return buildOddsCardFromItemUse(
      {
        kind: "exact",
        value: {
          possessionId: selectedItems[0] ?? "item_personal_shield",
          modeId: "deflect_round",
          privateToViewer: true,
          breakdownProbability: { numerator: 1, denominator: 6 },
          summary: "Reduce incoming wounds by 1 before Firefight 2× doubling.",
        },
      },
      commitLabel,
    );
  }

  return buildOddsCardFromDetection(
    {
      kind: "exact",
      value: {
        outcomes: {
          U: { numerator: 3, denominator: 6 },
          D: { numerator: 2, denominator: 6 },
          Dd: { numerator: 1, denominator: 6 },
          E: { numerator: 0, denominator: 6 },
        },
        breakdown: {
          title: "Detection / Operations Preview",
          baseLabel: "Evasion 4 vs Level 1 Base",
          terms: selectedItems.map((id) => ({
            label: id,
            delta: "-1 effective base level",
            privateToViewer: true,
          })),
          finalColumnOrTarget: "Col 4",
          notes: ["Deterministic preview computed from observable state."],
        },
      },
    },
    commitLabel,
  );
}

interface OrderChoice {
  mover?: MoverInfo | undefined;
  id: string;
  label: string;
  detail?: string | undefined;
  selected: boolean;
  enabled: boolean;
  choose: () => void;
}

function OrderChoices({ choices, award, locked, quick }: {
  choices: readonly OrderChoice[]; award: string | null; locked: boolean; quick: boolean;
}) {
  const [filter, setFilter] = useState("");
  const terms = filter.trim().toLowerCase().split(/\s+/);
  const matches = choices.filter(({ label, detail }) => {
    const text = (label + " " + (detail ?? "")).toLowerCase();
    return terms.every((term) => text.includes(term));
  });

  return (
    <>
      {choices.length >= 8 && (
        <label class="sp-orders-filter">
          <input
            type="search"
            aria-label="Filter choices"
            placeholder="Filter choices…"
            value={filter}
            onInput={(event) => setFilter(event.currentTarget.value)}
          />
          <span role="status">
            {matches.length} of {choices.length}
          </span>
        </label>
      )}
      {award && (
        <div class="sp-flight-source" {...dragSource("reward", "award", award, !locked)}>
          <strong>{award}</strong>
          <span>Drag onto a choice or select it below.</span>
        </div>
      )}
      <div class={`sp-orders-options${quick ? " sp-quick-picks" : ""}`} data-testid="live-legal-options">
        {matches.map((choice) => (
          <button
            key={choice.id}
            type="button"
            aria-pressed={choice.selected}
            class={choice.selected ? "sp-btn-active" : ""}
            disabled={locked || !choice.enabled}
            {...(award ? dropTarget("reward", id => !locked && choice.enabled && id === "award", choice.choose) : {})}
            onClick={choice.choose}
          >
            <span>{choice.label}</span>
            {choice.detail && <small>{choice.detail}</small>}
          </button>
        ))}
        {matches.length === 0 && <p>No matches. Clear the filter to see all choices.</p>}
      </div>
    </>
  );
}

const stepTitles: Readonly<Record<string, string>> = {
  place_starting_forces: "Preferred starting location",
  assign_possessions: "Choose equipment and recipient",
  select_environ: "Choose a location",
  select_mission: "Choose a mission",
  select_members: "Choose operatives",
  select_target: "Choose a target",
  confirm_or_add: "Review mission groups",
  reorganize_stacks: "Organize your forces",
  begin_movement_composite: "Prepare for movement",
  set_combat_posture: "Choose a combat posture",
  rearrange_equipment: "Redistribute equipment",
};

export function DecisionDrawer({
  open,
  docked = false,
  sessionKey = "default",
  onFocusHubTab,
  provinceBoardRenderer,
  onMoveTargets,
  onOpenPanelTab,
  prompt,
  observed,
  catalog,
  legal = null,
  queries = null,
  inputUnlocked,
  suppressedItemTriggers,
  onToggleSuppressItemTrigger,
  onSubmitAction,
  onClose,
  returnFocusEl,
  fallbackFocusEl = null,
  rejectionMessage = null,
  assetMap = {},
  tooltipsEnabled = true,
  playbackLog,
  seededEvents,
}: DecisionDrawerProps) {
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [outerScroll, setOuterScroll] = useState(false);
  const isLiveMode = legal !== null;
  const isProvince = catalog.ruleset.tier === "province";
  const [selectedItems, setSelectedItems] = useState<string[]>(() =>
    isLiveMode ? [] : ["item_personal_shield"],
  );
  const [declaredItemModes, setDeclaredItemModes] = useState<Readonly<Record<string, string>>>({});
  const [breakOff, setBreakOff] = useState<"none" | "inactive_only" | "all">("none");
  const [itemsByAssignmentIndex, setItemsByAssignmentIndex] = useState<
    Readonly<Record<number, readonly string[]>>
  >({});
  const [provinceOptOutDraft, setProvinceOptOutDraft] = useState(false);
  const [selectedMode, setSelectedMode] = useState<"firefight" | "hand_to_hand">("firefight");
  const [bonusOrder, setBonusOrder] = useState<string[]>(["D", "R"]);
  const [continueVariant, setContinueVariant] = useState<
    "unlock_draws" | "unlock_no_draws" | "short_no_unlocker" | "short_with_unlocker"
  >("unlock_draws");
  const [submitting, setSubmitting] = useState<boolean>(false);

  // Live legal action selection state isolated by (sessionKey, draftResumeKey ?? promptId, effectiveKind)
  const [selectedMover, setSelectedMover] = useState<string | null>(null);
  const [moverKindFilter, setMoverKindFilter] = useState<"all" | "transport" | "foot" | "military">("all");
  // Inspecting the map temporarily unmounts the assignment lanes. Keep
  // their unconfirmed roster here, scoped to this prompt and builder step.
  const [pendingTeam, setPendingTeam] = useState<string[]>([]);
  const [inspectedMissionIdx, setInspectedMissionIdx] = useState<number | null>(null);
  const preserveTeamRef = useRef<string[] | null>(null);
  const [selectedEnumeratedIdx, setSelectedEnumeratedIdx] = useState<number>(0);
  const [composedState, setComposedState] = useState<ComposedDraftState>(() =>
    createEmptyComposedDraftState(),
  );

  const draftBucketsRef = useRef<Map<string, DrawerDraftBucket>>(new Map());
  const activeDraftKey = buildDrawerDraftKey(sessionKey, prompt);
  const prevDraftKeyRef = useRef<string>(activeDraftKey);
  const prevResumeGroupRef = useRef<string | null>(prompt?.draftResumeKey ?? null);

  const liveDraftSnapshotRef = useRef<DrawerDraftBucket>({
    composedState,
    selectedEnumeratedIdx,
    selectedItems,
    declaredItemModes,
    breakOff,
    selectedMover,
    moverKindFilter,
    pendingTeam,
    inspectedMissionIdx,
    itemsByAssignmentIndex,
  });
  liveDraftSnapshotRef.current = {
    composedState,
    selectedEnumeratedIdx,
    selectedItems,
    declaredItemModes,
    breakOff,
    selectedMover,
    moverKindFilter,
    pendingTeam,
    inspectedMissionIdx,
    itemsByAssignmentIndex,
  };

  useLayoutEffect(() => {
    const prevKey = prevDraftKeyRef.current;
    const prevResumeGroup = prevResumeGroupRef.current;
    const nextResumeGroup = prompt?.draftResumeKey ?? null;

    if (prevKey !== activeDraftKey) {
      if (prevResumeGroup !== null && prevResumeGroup === nextResumeGroup) {
        draftBucketsRef.current.set(prevKey, liveDraftSnapshotRef.current);
      } else if (prevResumeGroup !== nextResumeGroup) {
        for (const key of [...draftBucketsRef.current.keys()]) {
          if (!nextResumeGroup || !key.startsWith(`${sessionKey}::${nextResumeGroup}::`)) {
            draftBucketsRef.current.delete(key);
          }
        }
      }

      const restored = draftBucketsRef.current.get(activeDraftKey);
      if (restored) {
        setSelectedMover(restored.selectedMover);
        setMoverKindFilter(restored.moverKindFilter);
        setInspectedMissionIdx(restored.inspectedMissionIdx);
        setSelectedEnumeratedIdx(restored.selectedEnumeratedIdx);
        setComposedState(restored.composedState);
        setSelectedItems([...restored.selectedItems]);
        setDeclaredItemModes(restored.declaredItemModes);
        setBreakOff(restored.breakOff);
        setPendingTeam([...restored.pendingTeam]);
        setItemsByAssignmentIndex(restored.itemsByAssignmentIndex);
      } else {
        setSelectedMover(null);
        setMoverKindFilter("all");
        setInspectedMissionIdx(null);
        setSelectedEnumeratedIdx(0);
        setComposedState(createEmptyComposedDraftState());
        setSelectedItems(isLiveMode ? [] : ["item_personal_shield"]);
        setDeclaredItemModes({});
        setBreakOff("none");
        setPendingTeam([]);
        setItemsByAssignmentIndex({});
      }
      setSubmitting(false);
      prevDraftKeyRef.current = activeDraftKey;
      prevResumeGroupRef.current = nextResumeGroup;
    }
  }, [activeDraftKey, isLiveMode, prompt?.draftResumeKey, sessionKey]);

  useLayoutEffect(() => {
    setProvinceOptOutDraft(false);
  }, [prompt?.promptId, observed.turn]);

  useEffect(() => {
    if (!open || prompt === null) {
      setOuterScroll(false);
      return;
    }
    const updateScrollMode = () => {
      const vh = typeof window !== "undefined" ? window.innerHeight : 800;
      const bodyHeight = bodyRef.current?.clientHeight ?? 240;
      setOuterScroll(vh <= 480 || bodyHeight < 120);
    };
    updateScrollMode();
    if (typeof ResizeObserver === "undefined" || !bodyRef.current) return;
    const ro = new ResizeObserver(updateScrollMode);
    ro.observe(bodyRef.current);
    if (drawerRef.current) ro.observe(drawerRef.current);
    return () => ro.disconnect();
  }, [open, prompt]);

  // Shared modal focus trap, Escape close & focus return (Gate J accessibility)
  useModalFocusTrap(!docked && open && prompt !== null, drawerRef, onClose, returnFocusEl, fallbackFocusEl);
  const dockOpen = docked && open && prompt !== null;
  const wasDocked = useRef(false);
  useLayoutEffect(() => {
    if (dockOpen && !wasDocked.current) drawerRef.current?.focus({ preventScroll: true });
    if (!open && wasDocked.current && document.activeElement === document.body) {
      (returnFocusEl?.isConnected ? returnFocusEl : fallbackFocusEl)?.focus({ preventScroll: true });
    }
    wasDocked.current = dockOpen;
  }, [dockOpen, open, returnFocusEl, fallbackFocusEl]);

  const includeInlineItems =
    prompt !== null &&
    (getDecisionPresentation(prompt.kind).inlineItemPanel ||
      prompt.kind === "item.respond" ||
      prompt.kind === "search.respond");

  // U-P2-2: Resolve base draft without items first so eligible item intersection runs BEFORE builder & odds.
  const baseLiveDraft = useMemo<Readonly<Record<string, unknown>>>(() => {
    if (legal === null || prompt === null) {
      return {};
    }
    if (legal.mode === "enumerated") {
      const safeIdx =
        selectedEnumeratedIdx >= 0 && selectedEnumeratedIdx < legal.actions.length
          ? selectedEnumeratedIdx
          : 0;
      return legal.actions[safeIdx]?.payload ?? {};
    }
    return resolveComposedBuilder(legal.builder, composedState, [], false).draft;
  }, [legal, prompt, selectedEnumeratedIdx, composedState]);

  const eligibleLiveItemIds = useMemo<readonly string[]>(() => {
    if (!isLiveMode || prompt === null) {
      return [];
    }
    return listEligibleDrawerItemIds(observed, catalog, prompt, baseLiveDraft);
  }, [isLiveMode, observed, catalog, prompt, baseLiveDraft]);

  const assignedMissionsCount = Array.isArray(composedState.draft["assignments"])
    ? composedState.draft["assignments"].length
    : 0;
  const activeAssignmentIndex =
    prompt?.kind === "missions.assign" && assignedMissionsCount > 0
      ? inspectedMissionIdx !== null && inspectedMissionIdx >= 0 && inspectedMissionIdx < assignedMissionsCount
        ? inspectedMissionIdx
        : assignedMissionsCount - 1
      : undefined;

  const activeDeclarationOptions = useMemo<DeclarationOptions>(
    () => ({
      observed,
      catalog,
      ...(Object.keys(declaredItemModes).length > 0 ? { declaredItemModes } : {}),
      ...(prompt?.kind === "opcombat.posture" ? { breakOff } : {}),
      ...(activeAssignmentIndex !== undefined ? { assignmentIndex: activeAssignmentIndex } : {}),
    }),
    [observed, catalog, declaredItemModes, breakOff, prompt?.kind, activeAssignmentIndex],
  );

  const activeAssignmentSelectedItems = useMemo<readonly string[]>(() => {
    if (prompt?.kind === "missions.assign" && activeAssignmentIndex !== undefined) {
      return itemsByAssignmentIndex[activeAssignmentIndex] ?? readDeclaredItemIds("missions.assign", composedState.draft, activeAssignmentIndex);
    }
    return selectedItems;
  }, [prompt?.kind, activeAssignmentIndex, itemsByAssignmentIndex, composedState.draft, selectedItems]);

  const effectiveSelectedItems = useMemo<readonly string[]>(
    () =>
      isLiveMode
        ? filterEligibleSelectedItems(activeAssignmentSelectedItems, eligibleLiveItemIds)
        : selectedItems,
    [isLiveMode, activeAssignmentSelectedItems, selectedItems, eligibleLiveItemIds],
  );

  useEffect(() => {
    if (!isLiveMode || prompt?.kind === "missions.assign") {
      return;
    }
    setSelectedItems((prev) => {
      const pruned = filterEligibleSelectedItems(prev, eligibleLiveItemIds);
      return pruned.length === prev.length ? prev : [...pruned];
    });
  }, [isLiveMode, eligibleLiveItemIds, prompt?.kind]);

  const liveResolution = useMemo(() => {
    if (legal === null || prompt === null) {
      return null;
    }
    if (legal.mode === "enumerated") {
      const safeIdx =
        selectedEnumeratedIdx >= 0 && selectedEnumeratedIdx < legal.actions.length
          ? selectedEnumeratedIdx
          : 0;
      const baseAction = legal.actions[safeIdx] ?? null;
      const draft = attachDeclaredItemsToDraft(
        baseAction?.payload ?? {},
        effectiveSelectedItems,
        includeInlineItems,
        prompt.kind,
        activeDeclarationOptions,
      );
      return {
        mode: "enumerated" as const,
        actions: legal.actions,
        selectedIdx: safeIdx,
        action: baseAction,
        canCommit: baseAction !== null,
        commitDisabledReason: baseAction === null ? "No legal action available." : null,
        draft,
      };
    }

    // The recommended first group can differ from the engine's insertion
    // order. Submit the displayed recommendation even if it was never moved.
    const defaultBonus = prompt.kind === "missions.bonusOrder" && !composedState.draft["groupIds"]
      ? legal.builder.describe({}).options.find(o => o.id === "default_order" && o.enabled)?.data
      : undefined;
    const baseState = defaultBonus ? { ...composedState, draft: defaultBonus } : composedState;
    const resolved = resolveComposedBuilder(
      legal.builder,
      baseState,
      effectiveSelectedItems,
      includeInlineItems,
      activeDeclarationOptions,
    );
    return {
      mode: "composed" as const,
      ...resolved,
      hasDraftSteps: !defaultBonus && resolved.hasDraftSteps,
    };
  }, [
    legal,
    prompt,
    selectedEnumeratedIdx,
    composedState,
    effectiveSelectedItems,
    includeInlineItems,
    activeDeclarationOptions,
  ]);

  const setupGear = isLiveMode && prompt?.kind === "setup.assignPossessions" &&
    Array.isArray(prompt.context["operativeIds"]) && prompt.context["operativeIds"].length > 0 &&
    Array.isArray(prompt.context["possessionIds"]) && prompt.context["possessionIds"].length > 0;
  const gearBoard = setupGear || (isLiveMode && prompt?.kind === "missions.rearrange");
  const gearAssignments = gearBoard ? [
    ...Object.entries((composedState.draft[setupGear ? "assignments" : "possessionAssignments"] ?? {}) as Record<string, string>)
      .map(([id, owner]) => ({ name: catalog.possessions.find(p => p.id === id)?.name ?? "Equipment", owner })),
    ...Object.entries((composedState.draft["transportAssignments"] ?? {}) as Record<string, string>)
      .map(([id, owner]) => ({ name: catalog.transports.find(t => t.id === id)?.name ?? "Transport", owner })),
  ] : [];
  const bonusPrompt = isLiveMode && prompt?.kind === "missions.bonusOrder";
  const drawPrompt = isLiveMode && prompt?.kind === "missions.drawOrStop";
  const missionPlay = drawPrompt || bonusPrompt || (isLiveMode && prompt?.kind === "missions.bankOrContinue");
  const continueEditing = gearBoard || bonusPrompt || (isLiveMode && (
    (prompt?.kind === "ops.reorganize" && composedState.draft["pass"] !== true) ||
    (prompt?.kind === "ops.move" && composedState.draft["boarding"] === true)));
  const stepRef = useRef<HTMLHeadingElement>(null);
  const reviewRef = useRef<HTMLElement>(null);
  const previousDraft = useRef(composedState);
  useLayoutEffect(() => {
    setInspectedMissionIdx(assignedMissionsCount > 0 ? assignedMissionsCount - 1 : null);
  }, [assignedMissionsCount]);

  useLayoutEffect(() => {
    if (previousDraft.current !== composedState) {
      if (preserveTeamRef.current !== null) {
        setPendingTeam(preserveTeamRef.current);
        preserveTeamRef.current = null;
      } else {
        setPendingTeam([]);
      }
    }
    if (open && previousDraft.current !== composedState && liveResolution?.mode === "composed") {
      const target = continueEditing ? null : liveResolution.desc.options.length ? stepRef.current : reviewRef.current;
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest" });
    }
    previousDraft.current = composedState;
  }, [open, composedState, liveResolution, continueEditing]);

  const deployment = useMemo(() =>
    isLiveMode && prompt?.kind === "setup.placeForces"
      ? deploymentLocations(observed, prompt)
      : null, [isLiveMode, prompt, observed]);
  const fromSpace = deployment?.size === 0;
  // Hiding can combine several items. The inline checkboxes own that draft,
  // so single-item builder shortcuts must not supply a second declaration.
  const hidingResponse = isLiveMode && prompt?.kind === "search.respond";
  const choices = useMemo<OrderChoice[]>(() => {
    if (!open || !liveResolution || hidingResponse || gearBoard || bonusPrompt) return [];
    if (liveResolution.mode === "enumerated") {
      return liveResolution.actions.map((action, idx) => ({
        id: String(idx),
        label: (prompt && eventChoiceLabel({ prompt, catalog, observed }, action.payload["optionId"])) ??
          formatLegalActionLabel(action, catalog, observed),
        detail: action.kind === "missions.drawOrStop"
          ? action.payload["decision"] === "draw" ? "Resolve an event, then check matching letters." : "End draws here, including every bonus draw."
          : action.kind === "missions.bankOrContinue" && prompt
            ? action.payload["decision"] === "bank" ? "Apply the current effect and finish this mission." : continueDetail(prompt)
            : undefined,
        selected: liveResolution.selectedIdx === idx,
        enabled: true,
        choose: () => setSelectedEnumeratedIdx(idx),
      }));
    }
    const { step, options } = liveResolution.desc;
    const locations = new Map(
      catalog.systems.flatMap((s) =>
        s.planets.flatMap((p) => p.environs.map((e) => [e.id, e] as const)),
      ),
    );
    // The stand-and-fight option plus inline checkboxes cover every combat
    // declaration. Item-specific shortcuts would put stale gear in the history.
    const available = options.filter((opt) =>
      (!deployment || deployment.has(opt.id)) &&
      !(step === "confirm_or_add" && opt.id === "commit" && liveResolution.canCommit) &&
      (prompt?.kind !== "ops.reorganize" || opt.id === "keep_env" || opt.id === "confirm_all") &&
      !(requiresLanding(prompt) && opt.id === "end_movement") &&
      (prompt?.kind !== "opcombat.posture" || !Array.isArray(opt.data?.["declaredItemIds"])),
    );
    return available.map((opt) => {
      const raw = formatComposedOptionLabel(opt, observed, catalog);
      const mission = step === "select_mission"
        ? catalog.missions.find(m => m.role === prompt?.role && m.code === opt.data?.["_code"])
        : undefined;
      const missionEnvId = typeof liveResolution.draft["_envId"] === "string"
        ? liveResolution.draft["_envId"]
        : typeof prompt?.context["environId"] === "string"
          ? prompt.context["environId"]
          : null;
      const label = step === "select_mission" && opt.id === "commit" ? "Return to team review"
        : prompt ? orderOptionLabel(prompt, observed, catalog, opt, raw) : raw;
      const location =
        prompt?.kind === "setup.placeForces"
          ? locations.get(opt.id)
          : step === "select_environ"
            ? locations.get(String(opt.data?.["environId"] ?? opt.data?.["_envId"] ?? opt.id))
            : undefined;
      const moveDetail = prompt?.kind === "ops.move" && opt.id !== "end_movement"
        ? moveDestinationDetail(opt.data, observed, catalog, prompt)
        : undefined;
      const locationMissionBrief = (() => {
        if (!location || moveDetail || !opt.enabled) return undefined;
        const allowLocationOnly = prompt?.kind === "setup.placeForces";
        const f = forecastDestinationMissions(observed, catalog, location.id, [], { allowLocationOnly });
        const topParts = [
          ...(f?.eligible.slice(0, 3).map(m => `${m.code} ${m.hitChancePct}%`) ?? []),
          ...(f?.unknown.slice(0, 2).map(m => `${m.code} Unknown`) ?? []),
        ];
        return `${location.environType} · Size ${location.size} · Resources ${location.resourceRating}` +
          (topParts.length > 0 ? ` · Missions: ${topParts.join(" · ")}` : "");
      })();
      return {
        id: opt.id,
        mover: prompt?.kind === "ops.move" ? moverForRoute(opt.data, catalog, observed) : undefined,
        label,
        detail: !opt.enabled
          ? opt.disabledReason
          : mission ? formatMissionOptionSummary(mission, catalog, missionEnvId)
          : moveDetail ?? locationMissionBrief,
        selected: liveResolution.activeOptionId === opt.id,
        enabled: opt.enabled,
        choose: () =>
          setComposedState((prev) => selectComposedOption(prev, step, opt.id, label, opt.data)),
      };
    });
  }, [open, liveResolution, catalog, observed, prompt, deployment, hidingResponse, gearBoard, bonusPrompt]);

  const movers = new Map<string, MoverInfo>();
  for (const choice of choices) {
    if (choice.mover && choice.enabled) movers.set(choice.mover.key, choice.mover);
  }
  const activeMover = selectedMover && movers.has(selectedMover) ? selectedMover : null;
  const visibleChoices = activeMover
    ? choices.filter(c => c.mover?.key === activeMover)
    : moverKindFilter !== "all" && movers.size > 0
      ? choices.filter(c => !c.mover || c.mover.kind === moverKindFilter)
      : choices;

  // Publish legal map targets before a fast pointer release can reach the chart.
  useLayoutEffect(() => {
    if (!dockOpen || !onMoveTargets || !prompt || !liveResolution || !inputUnlocked || submitting) return;
    // A landing is one destination choice. Keep every legal site selectable
    // during the forecast so the player can compare risks without backing out.
    if (prompt.kind === "ops.move" && requiresLanding(prompt) && legal?.mode === "composed") {
      const { step, options } = legal.builder.describe({});
      onMoveTargets(options.flatMap(option => {
        const id = option.data?.["destinationEnvironId"];
        if (!option.enabled || typeof id !== "string") return [];
        const label = formatComposedOptionLabel(option, observed, catalog);
        return [{ environId: id, mover: "flight", selected: true, choose: () =>
          setComposedState(selectComposedOption(resetComposedDraft(), step, option.id, label, option.data)) }];
      }));
      return () => onMoveTargets([]);
    }
    if (prompt.kind === "ops.move" && liveResolution.mode === "composed") {
      const targets = liveResolution.desc.options.flatMap(option => {
        const id = option.data?.["destinationEnvironId"];
        const originId = typeof option.data?.["originEnvironId"] === "string"
          ? option.data["originEnvironId"]
          : undefined;
        const choice = choices.find(c => c.id === option.id);
        if (!choice?.enabled || typeof id !== "string" || !choice.mover) return [];
        const mover = choice.mover.key;
        return [{ environId: id, mover, originEnvironId: originId, selected: mover === activeMover, choose: choice.choose }];
      });
      onMoveTargets(targets);
      return () => onMoveTargets([]);
    }
    // Also support direct click-on-map selection for 1:1 location-picking prompts.
    if (liveResolution.mode === "composed" &&
      prompt.kind === "missions.assign" && liveResolution.desc.step === "select_environ") {
      const targets = liveResolution.desc.options.flatMap(option => {
        const id = option.data?.["environId"] ?? option.data?.["_envId"];
        const choice = choices.find(c => c.id === option.id);
        if (!choice?.enabled || typeof id !== "string") return [];
        return [{ environId: id, mover: "order", selected: true, actionHint: "Select this location", choose: choice.choose }];
      });
      if (targets.length > 0) {
        onMoveTargets(targets);
        return () => onMoveTargets([]);
      }
    }
    if (liveResolution.mode === "enumerated" && (
      prompt.kind === "missions.chooseEnviron" ||
      prompt.kind === "combat.order"
    )) {
      const targets = liveResolution.actions.flatMap((action, idx) => {
        const id = action.payload["environId"] ?? action.payload["destinationEnvironId"];
        if (typeof id !== "string") return [];
        return [{ environId: id, mover: "order", selected: true, actionHint: "Select this location", choose: () => setSelectedEnumeratedIdx(idx) }];
      });
      if (targets.length > 0) {
        onMoveTargets(targets);
        return () => onMoveTargets([]);
      }
    }
  }, [onMoveTargets, activeMover, dockOpen, prompt, legal, observed, catalog, liveResolution, choices, inputUnlocked, submitting]);

  if (!open || prompt === null) {
    return null;
  }

  const presentation = getDecisionPresentation(prompt.kind);
  const copy = getDecisionCopy(prompt.kind);
  const triggerId = resolveItemRespondTriggerKey(prompt);
  const observedV2 = observed as ObservedState & Partial<ObservedStateV2>;
  const releasedProvinceOptOut =
    isProvince &&
    Boolean(observedV2.itemRespondOptOutsByRole?.[observed.viewerRole]?.includes(triggerId));
  const isSuppressed = isProvince
    ? releasedProvinceOptOut || provinceOptOutDraft
    : isTriggerSuppressedForTurn(suppressedItemTriggers, triggerId, observed.turn);

  const hubAvailableKinds = Array.isArray(prompt.context["availableKinds"])
    ? (prompt.context["availableKinds"] as unknown[]).filter(
        (k): k is DecisionKind => typeof k === "string" && k.length > 0,
      )
    : [];

  // RC3-P1-1 & U-P2-2: In live mode, restrict inline item checkboxes strictly to items eligible for this prompt & draft!
  const uniqueOwnedItems = isLiveMode
    ? eligibleLiveItemIds
    : [
        ...new Set(
          (observed.planets ?? [])
            .flatMap((p) => p.environs.flatMap((e) => e.operatives))
            .filter((op) => op.role === observed.viewerRole && op.ownedPossessionIds !== null)
            .flatMap((op) => op.ownedPossessionIds ?? []),
        ),
      ];
  const posById = new Map(catalog.possessions.map((p) => [p.id, p]));
  const itemNameById = new Map(catalog.possessions.map((p) => [p.id, p.name]));
  const itemOwnerNameById = new Map<string, string>();
  const allVisibleOperatives = [
    ...(observed.planets ?? []).flatMap((p) => p.environs.flatMap((e) => e.operatives)),
    ...provinceStacks(observed).flatMap((s) => s.stack.operatives),
  ];
  for (const op of allVisibleOperatives) {
    if (op.role !== observed.viewerRole || !op.ownedPossessionIds) continue;
    const opName = resolveCharacterDef(catalog, op)?.name;
    if (!opName) continue;
    for (const pid of op.ownedPossessionIds) {
      if (!itemOwnerNameById.has(pid)) itemOwnerNameById.set(pid, opName);
    }
  }

  const replaceMissionDraft = (
    optionId: string,
    optionLabel: string,
    nextDraft: Readonly<Record<string, unknown>>,
  ) => {
    setComposedState((prev) => ({
      draft: nextDraft,
      selectedByStep: {},
      history: [
        ...prev.history,
        {
          step: "confirm_or_add",
          optionId,
          optionLabel,
          prevDraft: prev.draft,
          prevSelectedByStep: prev.selectedByStep,
        },
      ],
    }));
  };

  const handleDeleteMission = (index: number) => {
    const current = Array.isArray(composedState.draft["assignments"])
      ? (composedState.draft["assignments"] as readonly Readonly<Record<string, unknown>>[])
      : [];
    const removed = current[index];
    if (!removed) return;
    const remaining = current.filter((_, i) => i !== index);
    const envId =
      composedState.draft["_envId"] ?? removed["environId"] ?? prompt.context["environId"];
    const nextDraft: Readonly<Record<string, unknown>> =
      remaining.length > 0
        ? { assignments: remaining, _envId: envId, _stage: "confirm_or_add" }
        : { assignments: [], _envId: envId, _stage: "select_mission" };
    replaceMissionDraft(`delete_mission_${index}`, "Removed mission group", nextDraft);
  };

  const handleEditMission = (index: number) => {
    const current = Array.isArray(composedState.draft["assignments"])
      ? (composedState.draft["assignments"] as readonly Readonly<Record<string, unknown>>[])
      : [];
    const target = current[index];
    if (!target) return;
    const remaining = current.filter((_, i) => i !== index);
    const envId =
      target["environId"] ?? composedState.draft["_envId"] ?? prompt.context["environId"];
    if (target["isCamp"] === true) {
      replaceMissionDraft(`edit_mission_${index}`, "Editing mission", {
        assignments: remaining,
        _envId: envId,
        _stage: "select_mission",
      });
      return;
    }
    const existingMembers = Array.isArray(target["memberIds"])
      ? (target["memberIds"] as unknown[]).filter((id): id is string => typeof id === "string")
      : [];
    preserveTeamRef.current = existingMembers;
    replaceMissionDraft(`edit_mission_${index}`, "Editing mission team", {
      assignments: remaining,
      _envId: envId,
      _code: target["missionCode"],
      _isCamp: false,
      _stage: "select_members",
    });
  };

  const toggleItem = (id: string) => {
    if (prompt.kind === "missions.assign" && activeAssignmentIndex !== undefined) {
      setItemsByAssignmentIndex((prev) => {
        const current = prev[activeAssignmentIndex] ?? effectiveSelectedItems;
        const next = current.includes(id)
          ? current.filter((item) => item !== id)
          : [...current, id];
        return { ...prev, [activeAssignmentIndex]: next };
      });
      return;
    }
    setSelectedItems((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const bonusOrderReorderedWarning =
    !isLiveMode &&
    prompt.kind === "missions.bonusOrder" &&
    bonusOrder.indexOf("R") < bonusOrder.indexOf("D");

  const lastComposedOptionLabel =
    composedState.history.length > 0
      ? composedState.history[composedState.history.length - 1]!.optionLabel
      : null;

  // U-P2-8: Derive commit button label dynamically from the selected action/option
  const bonusIds = liveResolution?.draft["groupIds"];
  const nextGroup = bonusPrompt && Array.isArray(bonusIds)
    ? observed.planets?.flatMap(p => p.environs).flatMap(e => e.missionGroups)
      .find(g => g.id === bonusIds[0] && g.role === observed.viewerRole)
    : undefined;
  const nextMission = nextGroup && catalog.missions.find(m => m.role === nextGroup.role && m.code === nextGroup.missionCode);
  const skipMissions = isLiveMode && prompt.kind === "missions.assign" &&
    liveResolution?.canCommit && Array.isArray(liveResolution.draft["assignments"]) &&
    liveResolution.draft["assignments"].length === 0;
  const dynamicCommitLabel = nextMission ? "Resolve " + nextMission.name
    : skipMissions ? "Skip Mission Assignment"
    : gearBoard && gearAssignments.length === 0
    ? setupGear && !Object.keys(prompt.context["initialAssignments"] ?? {}).length ? "Leave gear unassigned" : "Keep current equipment"
    : isLiveMode
    ? resolveCommitButtonLabel(
        prompt.kind,
        copy.commitLabel,
        liveResolution?.action ?? null,
        lastComposedOptionLabel,
      )
    : copy.commitLabel;

  const guidance = isLiveMode && !missionPlay ? orderGuide(prompt, observed, catalog, liveResolution?.draft ?? {}) : [];
  const disabledReason = orderInstruction(prompt, liveResolution?.commitDisabledReason ?? null);
  const forcedDraw = drawPrompt && choices.length === 1;
  // Preview the team being edited, even before Add team, OR the mission group
  // clicked in Review orders. The builder still validates and submits all confirmed groups.
  const editingStep = prompt.kind === "missions.assign" && liveResolution?.mode === "composed"
    ? liveResolution.desc.step : null;
  const confirmedAssignments = Array.isArray(liveResolution?.draft["assignments"])
    ? (liveResolution.draft["assignments"] as readonly Readonly<Record<string, unknown>>[])
    : [];
  const activeReviewMissionIdx =
    confirmedAssignments.length > 0
      ? inspectedMissionIdx !== null && inspectedMissionIdx >= 0 && inspectedMissionIdx < confirmedAssignments.length
        ? inspectedMissionIdx
        : confirmedAssignments.length - 1
      : undefined;
  const selectedReviewAssignment =
    activeReviewMissionIdx !== undefined ? confirmedAssignments[activeReviewMissionIdx] : undefined;
  const forecastDraft = editingStep === "select_members" || editingStep === "select_target"
    ? { ...liveResolution?.draft, assignments: [],
        memberIds: editingStep === "select_members" ? pendingTeam : liveResolution?.draft["_memberIds"] }
    : prompt.kind === "missions.assign" && selectedReviewAssignment
      ? {
          ...liveResolution?.draft,
          assignments: [selectedReviewAssignment],
          _envId: selectedReviewAssignment["environId"],
          _code: selectedReviewAssignment["missionCode"],
          _memberIds: selectedReviewAssignment["memberIds"],
          missionCode: undefined,
          memberIds: undefined,
        }
      : liveResolution?.draft ?? {};

  const moveDestinationId = prompt.kind === "ops.move" && typeof liveResolution?.draft["destinationEnvironId"] === "string"
    ? liveResolution.draft["destinationEnvironId"]
    : null;
  const selectedPlaceEnvironId = (() => {
    if (moveDestinationId !== null) return moveDestinationId;
    if (prompt.kind === "setup.placeForces") {
      const id =
        liveResolution?.draft["environId"] ??
        liveResolution?.draft["operativeEnvironId"] ??
        liveResolution?.draft["preferredEnvironId"] ??
        liveResolution?.draft["place_starting_forces"];
      if (typeof id === "string") return id;
    }
    if (prompt.kind === "missions.chooseEnviron" && typeof liveResolution?.draft["environId"] === "string") {
      return liveResolution.draft["environId"];
    }
    return null;
  })();
  const moveMissionForecast =
    isLiveMode && selectedPlaceEnvironId !== null && liveResolution?.draft["done"] !== true
      ? forecastDestinationMissions(
          observed,
          catalog,
          selectedPlaceEnvironId,
          prompt.kind === "ops.move" ? extractMovingOperativeIds(liveResolution?.draft, prompt) : [],
          { allowLocationOnly: prompt.kind === "setup.placeForces" },
        )
      : null;
  const bankDominoPreview =
    isProvince && isLiveMode && prompt.kind === "missions.bankOrContinue"
      ? (() => {
          const envId = typeof prompt.context["environId"] === "string" ? prompt.context["environId"] : null;
          const pId =
            (envId ? observed.planets?.find((p) => p.environs.some((e) => e.id === envId))?.id : undefined) ??
            (typeof prompt.context["planetId"] === "string" ? prompt.context["planetId"] : null);
          if (!pId) return null;
          const direction = prompt.role === "insurgent" ? "toward_insurgent" : "toward_hegemony";
          const res = previewLiveDomino(
            observed,
            catalog,
            { sourcePlanetId: pId, family: "diplomacy_or_coup_shift_gte_2", direction, shiftMagnitude: 2 },
            liveResolution?.draft ?? {},
            prompt.context,
          );
          return res.kind === "exact" && res.value.triggered ? res.value : null;
        })()
      : null;

  // Dedicated province.orbitalRescue live summary branch BEFORE generic missionPlay unavailable fallback.
  const previewModel =
    isLiveMode && prompt.kind === "province.orbitalRescue" && queries !== null
      ? buildLiveOddsCard(
          prompt,
          observed,
          catalog,
          queries,
          forecastDraft,
          liveResolution?.action ?? null,
          dynamicCommitLabel,
          Boolean(liveResolution?.canCommit && inputUnlocked && !submitting),
          disabledReason,
        )
      : skipMissions
    ? buildUnavailablePreviewCard(copy.title, "No mission groups will be sent.",
        dynamicCommitLabel, inputUnlocked && !submitting, disabledReason)
    : missionPlay
    ? buildUnavailablePreviewCard(copy.title,
        missionReview({ prompt, catalog, observed }, liveResolution?.action?.payload["decision"]),
        dynamicCommitLabel, Boolean(liveResolution?.canCommit && inputUnlocked && !submitting), disabledReason)
    : gearBoard
    ? buildUnavailablePreviewCard(copy.title, gearAssignments.length
      ? "Other equipment stays with its current owner."
      : "Each item stays with its current owner.", dynamicCommitLabel,
      Boolean(liveResolution?.canCommit && inputUnlocked && !submitting), disabledReason)
    : deployment && !lastComposedOptionLabel
      ? buildUnavailablePreviewCard(
          copy.title,
          fromSpace
            ? "No planetary placement during setup. Continue to the next step."
            : "With no preference, the engine assigns eligible forces to controlled locations.",
          fromSpace ? "Continue from space" : "Deploy automatically",
          Boolean(liveResolution?.canCommit && inputUnlocked && !submitting),
          disabledReason,
        )
      : isLiveMode && queries === null
        ? buildUnavailablePreviewCard(
            copy.title,
            "No forecast for this order.",
            dynamicCommitLabel,
            Boolean(liveResolution?.canCommit && inputUnlocked && !submitting),
            disabledReason,
          )
        : isLiveMode && queries !== null
          ? buildLiveOddsCard(
              prompt,
              observed,
              catalog,
              queries,
              forecastDraft,
              liveResolution?.action ?? null,
              dynamicCommitLabel,
              Boolean(liveResolution?.canCommit && inputUnlocked && !submitting),
              disabledReason,
            )
          : buildFixturePreviewModelForPrompt(
              prompt,
              selectedItems,
              copy.commitLabel,
              continueVariant,
            );

  // Name the order's planet to distinguish current control from projected outcomes.
  const controlPlanet = catalog.systems
    .flatMap((system) => system.planets)
    .find((planet) => previewModel.working.title === `Planetary Control (${planet.id})`);
  const hint = buildDecisionHint(prompt.kind);
  const board = legal?.mode === "composed" && liveResolution?.mode === "composed" ? {
    catalog, assetMap, draft: composedState.draft, builder: legal.builder,
    desc: liveResolution.desc, locked: !inputUnlocked || submitting,
    choose: (id: string, title: string, data: Readonly<Record<string, unknown>>) =>
      setComposedState(prev => selectComposedOption(prev, liveResolution.desc.step, id, title, data)),
  } : null;
  const award = prompt.kind === "reward.assign" || prompt.kind === "custody.reassignTransport" ||
    prompt.kind === "turn.replaceTransport"
    ? catalog.possessions.find(p => p.id === prompt.context["possessionId"])?.name ??
      catalog.transports.find(t => t.id === prompt.context["transportId"])?.name ??
      (prompt.kind === "reward.assign" ? "Mission reward" : "Transport")
    : null;

  const handleCommit = async () => {
    if (!inputUnlocked || submitting) {
      return;
    }
    setSubmitting(true);
    try {
      if (isLiveMode) {
        const baseAction = liveResolution?.action;
        if (baseAction === null || baseAction === undefined) {
          return;
        }
        const finalAction = attachDeclaredItemsToAction(
          baseAction,
          effectiveSelectedItems,
          includeInlineItems,
          isSuppressed ? triggerId : null,
          activeDeclarationOptions,
        );
        draftBucketsRef.current.delete(activeDraftKey);
        // App closes the submitted order on success. A second close here
        // can dismiss the next prompt when playback is instant.
        await onSubmitAction(finalAction);
        return;
      }
      await Promise.resolve(
        onSubmitAction({
          kind: prompt.kind,
          payload: {
            declaredItemIds: [...selectedItems],
            declaredItems: [...selectedItems],
            mode: selectedMode,
            bonusOrder,
            ...(prompt.kind === "item.respond" && isSuppressed
              ? { optOut: true, optOutTriggerKey: triggerId, triggerKey: triggerId, triggerId }
              : {}),
            summary: `${copy.commitLabel} (${prompt.kind})`,
          },
        }),
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      class={docked ? "sp-docked" : "sp-backdrop"}
      role="presentation"
      onClick={(e) => {
        if (!docked && e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={drawerRef}
        class={`sp-drawer sp-orders${fromSpace ? " sp-space-entry" : ""}`}
        data-decision-kind={prompt.kind}
        data-outer-scroll={outerScroll ? "true" : undefined}
        role={docked ? "region" : "dialog"}
        data-testid="decision-drawer"
        tabIndex={docked ? -1 : undefined}
        onKeyDown={e => {
          if (docked && e.key === "Escape" && !e.defaultPrevented) {
            e.stopPropagation();
            onClose();
          }
        }}
        aria-modal={docked ? undefined : "true"}
        aria-labelledby="sp-drawer-title"
      >
        <header class="sp-orders-head">
          <div>
            <div class="sp-orders-kicker">
              {observed.viewerRole === "insurgent" ? "Insurgent" : "Hegemony"} · Turn{" "}
              {observed.turn}
            </div>
            <h2 id="sp-drawer-title">{fromSpace ? "Enter from space" : requiresLanding(prompt) ? "Choose a landing site" : copy.title}</h2>
          </div>
          {docked && onOpenPanelTab && (
            <nav class="sp-orders-tabs" aria-label="Switch command panel view">
              <button type="button" class="sp-btn-xs" onClick={() => onOpenPanelTab("inspect")}>Inspect</button>
              <button type="button" class="sp-btn-xs" onClick={() => onOpenPanelTab("roster")}>Roster</button>
              <button type="button" class="sp-btn-xs" onClick={() => onOpenPanelTab("log")}>Log</button>
            </nav>
          )}
          {docked && (
            <button type="button" class="sp-inspect-order" onClick={() => {
              reviewRef.current?.focus({ preventScroll: true });
              reviewRef.current?.scrollIntoView({ block: "start" });
            }}>Review ↓</button>
          )}
          {!fromSpace && !docked && (
            <button type="button" onClick={onClose} aria-label="Review Board">
              Review Board
            </button>
          )}
          <button type="button" onClick={onClose} aria-label="Close decision drawer" data-testid="close-decision-drawer">
            ×
          </button>
        </header>
        {hubAvailableKinds.length > 1 && (
          <div
            class="sp-hub-tablist"
            role="tablist"
            aria-label="Decision hub tabs"
            data-testid="hub-tablist"
          >
            {hubAvailableKinds.map((kind, idx) => {
              const selected = kind === prompt.kind;
              const tabCopy = getDecisionCopy(kind);
              return (
                <button
                  key={kind}
                  id={`sp-hub-tab-${kind}`}
                  type="button"
                  role="tab"
                  class={`sp-btn-xs${selected ? " sp-btn-active" : ""}`}
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => void onFocusHubTab?.(kind)}
                  onKeyDown={(event) => {
                    const nextIdx =
                      event.key === "ArrowRight"
                        ? (idx + 1) % hubAvailableKinds.length
                        : event.key === "ArrowLeft"
                          ? (idx - 1 + hubAvailableKinds.length) % hubAvailableKinds.length
                          : event.key === "Home"
                            ? 0
                            : event.key === "End"
                              ? hubAvailableKinds.length - 1
                              : null;
                    if (nextIdx === null) return;
                    event.preventDefault();
                    const nextKind = hubAvailableKinds[nextIdx]!;
                    void onFocusHubTab?.(nextKind);
                    document.getElementById(`sp-hub-tab-${nextKind}`)?.focus();
                  }}
                >
                  {tabCopy.title}
                </button>
              );
            })}
          </div>
        )}
        <div class="sp-orders-body" ref={bodyRef}>
          <div class="sp-orders-main">
            {provinceBoardRenderer?.({
              prompt,
              observed,
              catalog,
              legal,
              queries,
              draft: liveResolution?.draft ?? composedState.draft,
              locked: !inputUnlocked || submitting,
              assetMap,
              tooltipsEnabled,
              selectedItems: effectiveSelectedItems,
              onSelectOption: (optionId, label, data) =>
                setComposedState((prev) =>
                  selectComposedOption(
                    prev,
                    liveResolution?.mode === "composed" ? liveResolution.desc.step : prompt.kind,
                    optionId,
                    label,
                    data,
                  ),
                ),
              onSubmitAction,
            })}
            {bankDominoPreview !== null && (
              <div class="sp-alert-banner" role="status" data-testid="domino-bank-banner">
                <div>
                  <strong>Domino cascade preview:</strong>{" "}
                  {bankDominoPreview.affectedPlanets
                    .map((p) => {
                      const name =
                        catalog.systems.flatMap((s) => s.planets).find((pl) => pl.id === p.planetId)?.name ??
                        p.planetId;
                      return `${name} (${p.beforeLoyalty} → ${p.afterLoyalty})`;
                    })
                    .join(" · ")}
                </div>
              </div>
            )}
            {!missionPlay && <p>
              {setupGear ? "Review your starting loadouts before movement." : prompt.kind === "item.respond"
                ? "Use an item, pass, or silence this request for the rest of the turn."
                : prompt.kind === "setup.placeForces"
                  ? fromSpace
                    ? "You control no planets. Your operatives and transports enter from space on turn one. Military units stay in the pool."
                    : "Pick a preferred location on a world you control, or deploy automatically. Military units follow terrain and stacking limits."
                  : requiresLanding(prompt)
                    ? "All flights land together. Each ship checks detection separately and uses its movement for the turn."
                    : copy.description}
            </p>}
            {missionPlay && liveResolution && (
              <MissionConsole prompt={prompt} catalog={catalog} observed={observed} queries={queries}
                draft={liveResolution.draft} locked={!inputUnlocked || submitting}
                bonusChoices={bonusPrompt && board ? board.builder.describe({}).options : []}
                onOrder={(option, label) => board?.choose(option.id, label, option.data ?? {})}
                seededEvents={seededEvents}
                playbackLog={playbackLog} />
            )}
            {!missionPlay &&
              (prompt.kind === "event.chooseOption" ||
                prompt.kind === "event.chooseForce" ||
                prompt.kind === "missions.chooseTarget" ||
                (prompt.kind === "item.respond" && prompt.context["trigger"] === "on_action_card_drawn")) && (
              <DrawnCardBanner
                prompt={prompt}
                catalog={catalog}
                observed={observed}
                seededEvents={seededEvents}
                playbackLog={playbackLog}
              />
            )}
            {isCombatStagePrompt(prompt.kind) && (
              <CombatStage
                prompt={prompt}
                observed={observed}
                catalog={catalog}
                draft={liveResolution?.draft ?? {}}
                assetMap={assetMap}
                seededEvents={seededEvents}
                playbackLog={playbackLog}
              />
            )}
            {board && prompt.kind === "missions.assign" && (
              <MissionSteps step={board.desc.step} draft={board.draft} prompt={prompt} catalog={catalog} />
            )}
            {!fromSpace && !missionPlay && !hint.startsWith("Review the 5-Part") && (
              <details class="sp-orders-tip" data-testid="drawer-tactical-hint">
                <summary>Tactical advice</summary>
                {prompt.kind === "item.respond"
                  ? "You can still respond to other types of requests this turn."
                  : hint}
              </details>
            )}

            {!fromSpace && isInteractiveDeploymentPrompt(prompt) && (
              <div class="sp-deploy-tip" data-testid="drawer-deployment-tip">
                Choose a primary location here, or close this window and use
                the <strong>Deploy</strong> tab to place each force separately.
              </div>
            )}

            {board && gearBoard && (
              <GearBoard {...board} key={prompt.promptId}
                prompt={prompt} observed={observed} tooltips={tooltipsEnabled} />
            )}
            {board && prompt.kind === "ops.reorganize" && <StackBoard {...board} />}
            {board && board.draft["boarding"] === true && prompt.kind === "ops.move" && (
              <BoardingParty {...board} observed={observed} prompt={prompt} />
            )}
            {movers.size > 0 && (
              <MoverSelector
                movers={Array.from(movers.values())}
                activeMover={activeMover}
                onSelectMover={setSelectedMover}
                kindFilter={moverKindFilter}
                onKindFilter={setMoverKindFilter}
                dockOpen={dockOpen}
                locked={!inputUnlocked || submitting}
                assetMap={assetMap}
              />
            )}
            {requiresLanding(prompt) && choices.length > 0 && (
              <LandingManifest
                prompt={prompt}
                catalog={catalog}
                assetMap={assetMap}
                canDrag={dockOpen && inputUnlocked && !submitting}
                guidanceLead={guidance[0]}
              />
            )}

            {!docked && choices.length >= 8 && (
              <button
                class="sp-orders-jump"
                type="button"
                onClick={() => reviewRef.current?.focus()}
              >
                Review orders ↓
              </button>
            )}
            {liveResolution && !fromSpace && !hidingResponse && !gearBoard && !bonusPrompt && !forcedDraw && (
              <section aria-labelledby="sp-orders-step">
                <h3 id="sp-orders-step" ref={stepRef} tabIndex={0}>
                  {board?.desc.step === "confirm_or_add"
                    ? "Next mission action"
                    : choices.length === 0
                    ? "Your selection"
                    : liveResolution.mode === "composed"
                      ? (stepTitles[liveResolution.desc.step] ?? "Choose an order")
                      : "Choose an action"}
                </h3>
                {board?.desc.step === "select_members" && (
                  <MissionTeam {...board} role={prompt.role} team={pendingTeam} setTeam={setPendingTeam} />
                )}
                {board?.desc.step === "select_mission" && prompt.kind === "missions.assign" && (
                  <MissionReferenceGuide
                    missions={catalog.missions.filter(
                      m => m.role === prompt.role && m.availableTiers.includes(catalog.ruleset.tier),
                    )}
                    catalog={catalog}
                    environId={
                      typeof board.draft["_envId"] === "string"
                        ? board.draft["_envId"]
                        : typeof prompt.context["environId"] === "string"
                          ? prompt.context["environId"]
                          : null
                    }
                  />
                )}
                {choices.length > 0 ? (
                  <OrderChoices
                    key={prompt.promptId + ":" + composedState.history.length + ":" + activeMover}
                    choices={visibleChoices}
                    award={award}
                    locked={!inputUnlocked || submitting}
                    quick={board?.desc.step === "select_members"}
                  />
                ) : board?.desc.step === "confirm_or_add" && Array.isArray(board.draft["assignments"]) &&
                  board.draft["assignments"].length > 0 ? (
                  <p class="sp-muted">No additional mission groups can be added here. Edit or remove a group under Review orders, or commit below.</p>
                ) : (
                  <div data-testid="live-legal-ready">
                    {lastComposedOptionLabel ??
                      disabledReason ??
                      "Review your orders."}
                  </div>
                )}
              </section>
            )}

            {/* Disabled mode clarity for opcombat.engage (fixture mode) */}
            {!isLiveMode && prompt.kind === "opcombat.engage" && (
              <fieldset class="sp-section">
                <legend style="font-weight:700;">Combat Weapon Mode (Locked for Combat)</legend>
                <div style="display:flex;flex-direction:column;gap:6px;">
                  <button
                    type="button"
                    class={selectedMode === "firefight" ? "sp-btn-active" : ""}
                    onClick={() => setSelectedMode("firefight")}
                  >
                    Firefight (2× wounds — Enabled)
                  </button>
                  <button type="button" disabled aria-describedby="sp-disabled-h2h-reason">
                    Hand-to-Hand (Disabled)
                  </button>
                  <span id="sp-disabled-h2h-reason" class="sp-muted">
                    Disabled reason: Squads always fight Firefight.
                  </span>
                </div>
              </fieldset>
            )}

            {/* Start Rebellion conditional copy simulator for U4 fixture verification */}
            {!isLiveMode && prompt.kind === "missions.bankOrContinue" && (
              <section class="sp-section" aria-label="Start Rebellion dependency branch">
                <h4>Diplomacy / Start Rebellion Unlock Status</h4>
                <label style="display:flex;flex-direction:column;gap:4px;">
                  <span class="sp-muted">Loyalty Distance Scenario:</span>
                  <select
                    value={continueVariant}
                    onChange={(e) =>
                      setContinueVariant(
                        (e.currentTarget as HTMLSelectElement).value as typeof continueVariant,
                      )
                    }
                  >
                    <option value="unlock_draws">1 step short · draws remain</option>
                    <option value="unlock_no_draws">1 step short · 0 draws left</option>
                    <option value="short_no_unlocker">2 steps short · no other unlocker</option>
                    <option value="short_with_unlocker">
                      2 steps short · Coup/Diplomacy active
                    </option>
                  </select>
                </label>
              </section>
            )}

            {/* Bonus Order reorder with explicit warning (fixture mode) */}
            {!isLiveMode && prompt.kind === "missions.bonusOrder" && (
              <section class="sp-section" aria-label="Bonus Draw Order">
                <h4>C3 Bonus Draw Sequence</h4>
                <div class="sp-chip-row">
                  {bonusOrder.map((code, idx) => (
                    <span key={code} class="sp-pill">
                      {`${idx + 1}. ${code === "D" ? "Diplomacy (D)" : "Start Rebellion (R)"}`}
                    </span>
                  ))}
                </div>
                <button type="button" onClick={() => setBonusOrder((prev) => [...prev].reverse())}>
                  Swap Bonus Draw Order
                </button>
                {bonusOrderReorderedWarning && (
                  <div class="sp-alert-banner" role="alert">
                    <span class="sp-alert-icon" aria-hidden="true">
                      !
                    </span>
                    <div>
                      <strong>Order Warning:</strong> Start Rebellion (R) is scheduled before
                      Diplomacy (D). R drawn before loyalty reaches Unrest is not counted.
                    </div>
                  </div>
                )}
              </section>
            )}

            {/* Break-off selector for opcombat.posture */}
            {isLiveMode && prompt.kind === "opcombat.posture" && (
              <fieldset class="sp-section" data-testid="combat-breakoff-selector">
                <legend style="font-weight:700;">Break-Off Attempt</legend>
                <div class="sp-chip-row">
                  {(
                    [
                      ["none", "Stand & Fight"],
                      ["inactive_only", "Inactive Only"],
                      ["all", "All Break Off"],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      class={`sp-btn-xs${breakOff === val ? " sp-btn-active" : ""}`}
                      aria-pressed={breakOff === val}
                      disabled={!inputUnlocked || submitting}
                      onClick={() => setBreakOff(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </fieldset>
            )}

            {/* Inline Item Declaration Panel */}
            {presentation.inlineItemPanel && (!isLiveMode || uniqueOwnedItems.length > 0) && (
              <section class="sp-section" aria-label="Inline Item Declaration Panel">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                  <h4>Declare Personal Items</h4>
                  {hidingResponse && (
                    <button type="button" onClick={() => setSelectedItems([])}>Declare No Items</button>
                  )}
                  <span class="sp-private-badge">Only you can see this</span>
                </div>
                <p class="sp-item-declare-note">
                  Even permanent passive items stay hidden (OFF) until you check them here to reveal the item and apply its bonus.
                </p>
                {uniqueOwnedItems.length === 0 ? (
                  <div class="sp-muted">You have no items to declare.</div>
                ) : (
                  uniqueOwnedItems.map((itemId) => {
                    const posDef = posById.get(itemId);
                    const iconUrl = posDef?.assetRefs?.icon
                      ? assetMap[posDef.assetRefs.icon]
                      : undefined;
                    const ownerName = itemOwnerNameById.get(itemId);
                    const selectedModeId = declaredItemModes[itemId] ?? posDef?.modes[0]?.id;
                    const primaryMode =
                      posDef?.modes.find((m) => m.id === selectedModeId) ?? posDef?.modes[0];
                    const hasMultipleModes = (posDef?.modes.length ?? 0) > 1;
                    const isChecked = effectiveSelectedItems.includes(itemId);
                    const durabilityLabel =
                      primaryMode?.durability.kind === "permanent"
                        ? "Permanent"
                        : primaryMode?.durability.kind === "single_use"
                          ? "Single use"
                          : primaryMode?.durability.kind === "breakdown"
                            ? "Breakdown roll"
                            : null;
                    const detailParts = [
                      primaryMode?.label ?? "Applies item effect",
                      durabilityLabel,
                    ].filter(Boolean);
                    return (
                      <div key={itemId}>
                        <Tooltip
                          content={posDef ? buildPossessionTooltip(posDef) : null}
                          enabled={tooltipsEnabled}
                        >
                          <label class="sp-item-declare-row">
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onChange={() => toggleItem(itemId)}
                            />
                            {iconUrl !== undefined && (
                              <img src={iconUrl} alt="" aria-hidden="true" width="18" height="18" style="margin-top:2px;" />
                            )}
                            <span class="sp-item-declare-text">
                              <span class="sp-item-declare-title">
                                <strong>{itemNameById.get(itemId) ?? itemId}</strong>
                                {ownerName && <span class="sp-item-declare-owner">{ownerName}</span>}
                                <span class="sp-item-status-pill" data-active={isChecked || undefined}>
                                  {isChecked ? "Active · Revealed" : "Hidden · OFF"}
                                </span>
                              </span>
                              {detailParts.length > 0 && (
                                <small class="sp-item-declare-meta">{detailParts.join(" · ")}</small>
                              )}
                            </span>
                          </label>
                        </Tooltip>
                        {isChecked && hasMultipleModes && posDef && (
                          <div class="sp-item-mode-select" style="margin:4px 0 6px 26px;">
                            <label>
                              <span class="sp-muted">Mode: </span>
                              <select
                                aria-label={`Mode for ${posDef.name}`}
                                value={selectedModeId ?? ""}
                                onChange={(e) =>
                                  setDeclaredItemModes((prev) => ({
                                    ...prev,
                                    [itemId]: (e.currentTarget as HTMLSelectElement).value,
                                  }))
                                }
                              >
                                {posDef.modes.map((m) => (
                                  <option key={m.id} value={m.id}>
                                    {m.label}
                                  </option>
                                ))}
                              </select>
                            </label>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </section>
            )}

            {/* Explicit player-controlled opt-out for item.respond (NEVER inferred) */}
            {prompt.kind === "item.respond" && (
              <section class="sp-section" aria-label="Item prompt suppression preference">
                <label style="display:flex;align-items:center;gap:8px;min-height:36px;cursor:pointer;">
                  <input
                    type="checkbox"
                    checked={isSuppressed}
                    onChange={(e) => {
                      const checked = (e.currentTarget as HTMLInputElement).checked;
                      if (isProvince) {
                        setProvinceOptOutDraft(checked);
                      } else {
                        onToggleSuppressItemTrigger(triggerId, checked);
                      }
                    }}
                  />
                  <span>{isProvince ? "Don't ask again this player turn" : "Don't ask again this turn"}</span>
                </label>
                <div class="sp-muted">This applies only to this type of request.</div>
              </section>
            )}
          </div>
          <section class="sp-orders-review" ref={reviewRef} tabIndex={0} aria-label="Review orders">
            <h3 class="sp-orders-kicker">Review orders</h3>
            {guidance.length > 0 && (
              <div class="sp-order-guide" data-testid="order-guide" aria-live="polite">
                {guidance.map((line, i) => i ? <div key={i}>{line}</div> : <strong key={i}>{line}</strong>)}
              </div>
            )}
            {rejectionMessage && (
              <div class="sp-alert-banner" role="alert" data-testid="drawer-rejection-banner">
                {rejectionMessage}
              </div>
            )}
            <div aria-live="polite" aria-atomic="true">
              {liveResolution?.mode === "enumerated" && !missionPlay && (
                <strong>{choices.find((c) => c.selected)?.label}</strong>
              )}
              {liveResolution?.mode === "composed" && !deployment && !hidingResponse && !gearBoard && !bonusPrompt &&
                (prompt.kind === "missions.assign" && Array.isArray(composedState.draft["assignments"]) &&
                  composedState.draft["assignments"].length > 0
                  ? (
                    <MissionSummary
                      draft={composedState.draft}
                      catalog={catalog}
                      role={prompt.role}
                      locked={!inputUnlocked || submitting}
                      selectedIndex={editingStep === "select_members" || editingStep === "select_target" ? undefined : activeReviewMissionIdx}
                      onSelect={editingStep === "select_members" || editingStep === "select_target" ? undefined : setInspectedMissionIdx}
                      onEdit={handleEditMission}
                      onDelete={handleDeleteMission}
                    />
                  )
                  : composedState.history.length > 0 ? (
                  <ol class="sp-orders-history" data-testid="composed-draft-summary">
                    {(continueEditing ? composedState.history.slice(-1) : composedState.history).map((entry, idx) => (
                      <li key={idx}>{entry.optionLabel}</li>
                    ))}
                  </ol>
                ) : (
                  <span class="sp-muted">
                    {guidance.length ? null : liveResolution.canCommit
                      ? "No changes selected."
                      : "Choose an option to continue."}
                  </span>
                ))}
              {gearBoard && (gearAssignments.length === 0
                ? null
                : <ul class="sp-orders-history">
                    {gearAssignments.map(({ name, owner }, idx) => (
                      <li key={idx}>
                        {name} → {resolveCharacterDefById(catalog, owner)?.name ?? "Operative"}
                      </li>
                    ))}
                  </ul>
                )}
              {hidingResponse && effectiveSelectedItems.length === 0 && <strong>No items declared</strong>}
              {deployment && (
                <strong data-testid="deployment-review">
                  {fromSpace ? "Entry from space" : lastComposedOptionLabel ?? "Automatic deployment"}
                </strong>
              )}
              {isLiveMode && includeInlineItems && effectiveSelectedItems.length > 0 && (
                <p>
                  <span class="sp-private-badge">Only you can see this</span>{" "}
                  {effectiveSelectedItems.map((id) => itemNameById.get(id) ?? id).join(", ")}
                </p>
              )}
            </div>
            {liveResolution?.mode === "composed" &&
              (liveResolution.canStepBack || liveResolution.hasDraftSteps) && (
                <div
                  class="sp-chip-row"
                  style="margin-top:6px;"
                  data-testid="composed-draft-controls"
                >
                  {liveResolution.canStepBack && (
                    <button
                      type="button"
                      onClick={() => setComposedState((prev) => stepBackComposedDraft(prev))}
                    >
                      Back
                    </button>
                  )}
                  {liveResolution.hasDraftSteps && (
                    <button
                      type="button"
                      onClick={() => {
                        setComposedState(resetComposedDraft());
                        setSelectedItems([]);
                      }}
                    >
                      Reset Draft
                    </button>
                  )}
                </div>
              )}

            {moveMissionForecast !== null && (
              <DestinationMissionForecastCard forecast={moveMissionForecast} />
            )}

            <OddsCard
              model={previewModel}
              controlPlanetName={controlPlanet?.name}
              viewerRole={observed.viewerRole}
              hideCommitButton
            />

            {!isLiveMode && presentation.passLabel !== null && (
              <button
                type="button"
                aria-disabled={!inputUnlocked || submitting ? "true" : undefined}
                disabled={!inputUnlocked || submitting}
                onClick={async () => {
                  if (!inputUnlocked || submitting) {
                    return;
                  }
                  setSubmitting(true);
                  try {
                    await Promise.resolve(
                      onSubmitAction({
                        kind: prompt.kind,
                        payload: {
                          pass: true,
                          summary: `${presentation.passLabel} (${prompt.kind})`,
                        },
                      }),
                    );
                  } finally {
                    setSubmitting(false);
                  }
                }}
              >
                {presentation.passLabel}
              </button>
            )}
          </section>
        </div>
        <div class="sp-orders-commit">
          {!previewModel.commitAction.enabled && previewModel.commitAction.disabledReason && (
            <p class="sp-muted sp-commit-hint" id="sp-drawer-commit-reason">
              {previewModel.commitAction.disabledReason}
            </p>
          )}
          <button
            type="button"
            class="sp-btn-primary"
            data-role={observed.viewerRole}
            aria-disabled={!previewModel.commitAction.enabled ? "true" : undefined}
            aria-describedby={
              !previewModel.commitAction.enabled && previewModel.commitAction.disabledReason
                ? "sp-drawer-commit-reason"
                : undefined
            }
            onClick={() => {
              if (!previewModel.commitAction.enabled) return;
              void handleCommit();
            }}
          >
            {previewModel.commitAction.label}
          </button>
        </div>
      </div>
    </div>
  );
}
