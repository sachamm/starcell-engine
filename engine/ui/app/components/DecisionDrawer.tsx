import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type {
  GameAction,
  ObservedState,
  PublicCatalog,
  VisiblePrompt,
} from "../../../core/client.js";
import type { LegalActionSet } from "../../../rules/legal/types.js";
import type { RulesQuerySet } from "../../../rules/queries/types.js";
import {
  getDecisionCopy,
  getDecisionPresentation,
} from "../../view-model/decision-presentation.js";
import { isInteractiveDeploymentPrompt } from "../../view-model/deployment.js";
import {
  attachDeclaredItemsToAction,
  attachDeclaredItemsToDraft,
  buildLiveOddsCard,
  createEmptyComposedDraftState,
  filterEligibleSelectedItems,
  formatComposedOptionLabel,
  formatLegalActionLabel,
  isTriggerSuppressedForTurn,
  listEligibleDrawerItemIds,
  resetComposedDraft,
  resolveCommitButtonLabel,
  resolveComposedBuilder,
  resolveItemRespondTriggerKey,
  selectComposedOption,
  stepBackComposedDraft,
  type ComposedDraftState,
  type SuppressedTriggerMap,
} from "../../view-model/live-decision.js";
import {
  buildOddsCardFromContinueMission,
  buildOddsCardFromDetection,
  buildOddsCardFromItemUse,
  buildOddsCardFromOperativeCombat,
  formatOrderedShieldMath,
  formatStartRebellionAssignmentHint,
  type OddsCardModel,
} from "../../view-model/odds-card.js";
import { buildDecisionHint, buildPossessionTooltip } from "../../view-model/rules-glossary.js";
import { OddsCard } from "./OddsCard.js";
import { Tooltip } from "./Tooltip.js";
import { useModalFocusTrap } from "./useModalFocusTrap.js";

export interface DecisionDrawerProps {
  readonly open: boolean;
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
}

function buildFixturePreviewModelForPrompt(
  prompt: VisiblePrompt,
  selectedItems: readonly string[],
  commitLabel: string,
  continueScenarioVariant: "unlock_draws" | "unlock_no_draws" | "short_no_unlocker" | "short_with_unlocker",
): OddsCardModel {
  if (prompt.kind === "missions.bankOrContinue") {
    const scenarioParams =
      continueScenarioVariant === "unlock_draws"
        ? { stepsToUnrest: 1, bankedShift: 1, otherUnlockersRemaining: false, drawsRemainingForRebellion: 2 }
        : continueScenarioVariant === "unlock_no_draws"
          ? { stepsToUnrest: 1, bankedShift: 1, otherUnlockersRemaining: false, drawsRemainingForRebellion: 0 }
          : continueScenarioVariant === "short_no_unlocker"
            ? { stepsToUnrest: 2, bankedShift: 1, otherUnlockersRemaining: false, drawsRemainingForRebellion: 2 }
            : { stepsToUnrest: 2, bankedShift: 1, otherUnlockersRemaining: true, drawsRemainingForRebellion: 2 };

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

export function DecisionDrawer({
  open,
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
}: DecisionDrawerProps) {
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const isLiveMode = legal !== null;
  const [selectedItems, setSelectedItems] = useState<string[]>(() =>
    isLiveMode ? [] : ["item_personal_shield"],
  );
  const [selectedMode, setSelectedMode] = useState<"firefight" | "hand_to_hand">("firefight");
  const [bonusOrder, setBonusOrder] = useState<string[]>(["D", "R"]);
  const [continueVariant, setContinueVariant] = useState<
    "unlock_draws" | "unlock_no_draws" | "short_no_unlocker" | "short_with_unlocker"
  >("unlock_draws");
  const [submitting, setSubmitting] = useState<boolean>(false);

  // Live legal action selection state (reset whenever promptId changes)
  const [selectedEnumeratedIdx, setSelectedEnumeratedIdx] = useState<number>(0);
  const [composedState, setComposedState] = useState<ComposedDraftState>(() =>
    createEmptyComposedDraftState(),
  );

  useEffect(() => {
    setSelectedEnumeratedIdx(0);
    setComposedState(createEmptyComposedDraftState());
    setSelectedItems(isLiveMode ? [] : ["item_personal_shield"]);
    setSubmitting(false);
  }, [prompt?.promptId, isLiveMode]);

  // Shared modal focus trap, Escape close & focus return (Gate J accessibility)
  useModalFocusTrap(open && prompt !== null, drawerRef, onClose, returnFocusEl, fallbackFocusEl);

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

  const effectiveSelectedItems = useMemo<readonly string[]>(
    () =>
      isLiveMode
        ? filterEligibleSelectedItems(selectedItems, eligibleLiveItemIds)
        : selectedItems,
    [isLiveMode, selectedItems, eligibleLiveItemIds],
  );

  useEffect(() => {
    if (!isLiveMode) {
      return;
    }
    setSelectedItems((prev) => {
      const pruned = filterEligibleSelectedItems(prev, eligibleLiveItemIds);
      return pruned.length === prev.length ? prev : [...pruned];
    });
  }, [isLiveMode, eligibleLiveItemIds]);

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

    const resolved = resolveComposedBuilder(
      legal.builder,
      composedState,
      effectiveSelectedItems,
      includeInlineItems,
    );
    return {
      mode: "composed" as const,
      ...resolved,
    };
  }, [legal, prompt, selectedEnumeratedIdx, composedState, effectiveSelectedItems, includeInlineItems]);

  if (!open || prompt === null) {
    return null;
  }

  const presentation = getDecisionPresentation(prompt.kind);
  const copy = getDecisionCopy(prompt.kind);
  const triggerId = resolveItemRespondTriggerKey(prompt);
  const isSuppressed = isTriggerSuppressedForTurn(
    suppressedItemTriggers,
    triggerId,
    observed.turn,
  );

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

  const toggleItem = (id: string) => {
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
  const dynamicCommitLabel = isLiveMode
    ? resolveCommitButtonLabel(
        prompt.kind,
        copy.commitLabel,
        liveResolution?.action ?? null,
        lastComposedOptionLabel,
      )
    : copy.commitLabel;

  const previewModel =
    isLiveMode && queries !== null
      ? buildLiveOddsCard(
          prompt,
          observed,
          catalog,
          queries,
          liveResolution?.draft ?? {},
          liveResolution?.action ?? null,
          dynamicCommitLabel,
          Boolean(liveResolution?.canCommit && inputUnlocked && !submitting),
          liveResolution?.commitDisabledReason ?? null,
        )
      : buildFixturePreviewModelForPrompt(
          prompt,
          selectedItems,
          copy.commitLabel,
          continueVariant,
        );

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
        );
        const accepted = await Promise.resolve(onSubmitAction(finalAction));
        // U-P2-5: Keep DecisionDrawer open when submission is rejected
        if (accepted !== false) {
          onClose();
        }
        return;
      }
      const accepted = await Promise.resolve(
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
      if (accepted !== false) {
        onClose();
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      class="sp-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={drawerRef}
        class="sp-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sp-drawer-title"
      >
        <header style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <div>
            <h2 id="sp-drawer-title" style="margin:0;font-size:16px;">
              {copy.title}
            </h2>
            <div class="sp-muted">{`${prompt.kind} · Slice ${presentation.slice}`}</div>
          </div>
          <div style="display:flex;gap:6px;">
            <button type="button" onClick={onClose} aria-label="Review Board">
              Review Board
            </button>
            <button type="button" onClick={onClose} aria-label="Close decision drawer">
              Close
            </button>
          </div>
        </header>

        <p style="margin:0;">{copy.description}</p>

        <div class="sp-tooltip-hint" data-testid="drawer-tactical-hint" style="font-size:12px;">
          <strong>Tactical Hint:</strong> {buildDecisionHint(prompt.kind)}
        </div>

        {isInteractiveDeploymentPrompt(prompt) && (
          <div class="sp-deploy-tip" data-testid="drawer-deployment-tip">
            <strong>Tip:</strong> Close this drawer to place and split units &amp; operatives
            directly on the Star System map using the <strong>Deploy</strong> panel, or choose a
            quick primary environ below.
          </div>
        )}

        {isLiveMode &&
          prompt.kind === "setup.assignPossessions" &&
          liveResolution !== null &&
          liveResolution.mode === "composed" &&
          (() => {
            const ctxOpIds = Array.isArray(prompt.context["operativeIds"])
              ? (prompt.context["operativeIds"] as readonly string[])
              : (observed.planets ?? []).flatMap((p) =>
                  p.environs.flatMap((e) =>
                    e.operatives
                      .filter(
                        (o) =>
                          o.role === prompt.role &&
                          (o.lane === "mission_stack" || o.lane === "in_transit"),
                      )
                      .map((o) => o.id),
                  ),
                );
            const ctxPosIds = Array.isArray(prompt.context["possessionIds"])
              ? (prompt.context["possessionIds"] as readonly string[])
              : [];
            if (ctxOpIds.length === 0 || ctxPosIds.length === 0) {
              return null;
            }
            const currentAssignments =
              typeof composedState.draft["assignments"] === "object" &&
              composedState.draft["assignments"] !== null &&
              !Array.isArray(composedState.draft["assignments"])
                ? (composedState.draft["assignments"] as Readonly<Record<string, string>>)
                : {};
            const charById = new Map(catalog.characters.map((c) => [c.id, c]));
            const unassignedPosIds = ctxPosIds.filter((pid) => currentAssignments[pid] === undefined);

            return (
              <section
                class="sp-poss-board"
                data-testid="assign-possessions-board"
                aria-label="Starting Gear Assignment Board"
              >
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
                  <h4 style="margin:0;">Starting Gear &amp; Operatives</h4>
                  <span class="sp-pill">{`${ctxPosIds.length - unassignedPosIds.length}/${ctxPosIds.length} Assigned`}</span>
                </div>

                <div class="sp-poss-ops-grid">
                  {ctxOpIds.map((opId) => {
                    const ch = charById.get(opId);
                    const portrait = ch?.assetRefs?.portrait
                      ? assetMap[ch.assetRefs.portrait]
                      : undefined;
                    const held = Object.entries(currentAssignments)
                      .filter(([, ownerId]) => ownerId === opId)
                      .map(([pid]) => pid);
                    return (
                      <div key={opId} class="sp-poss-op-card">
                        <div style="display:flex;align-items:center;gap:8px;">
                          {portrait !== undefined && (
                            <img
                              src={portrait}
                              alt=""
                              aria-hidden="true"
                              width="28"
                              height="28"
                              class="sp-portrait-mini"
                            />
                          )}
                          <div style="min-width:0;flex:1;">
                            <div style="font-weight:700;font-size:12px;">{ch?.name ?? opId}</div>
                            {ch !== undefined && (
                              <div class="sp-muted" style="font-size:10.5px;font-family:var(--sp-font-mono);">
                                {`CMB ${ch.combat} · INT ${ch.intelligence} · DIP ${ch.diplomacy} · NAV ${ch.navigation}`}
                              </div>
                            )}
                          </div>
                        </div>
                        <div class="sp-chip-row">
                          {held.length === 0 ? (
                            <span class="sp-muted" style="font-size:11px;">No assigned gear</span>
                          ) : (
                            held.map((pid) => {
                              const posLabel = itemNameById.get(pid) ?? pid;
                              return (
                                <button
                                  key={pid}
                                  type="button"
                                  class="sp-btn-xs sp-poss-chip-btn"
                                  aria-label={`Unassign ${posLabel} from ${ch?.name ?? opId}`}
                                  onClick={() => {
                                    const nextMap: Record<string, string> = { ...currentAssignments };
                                    delete nextMap[pid];
                                    setComposedState((prev) =>
                                      selectComposedOption(
                                        prev,
                                        "assign_possessions",
                                        `unassign_${pid}`,
                                        `Removed ${posLabel}`,
                                        { assignments: nextMap, _done: false },
                                      ),
                                    );
                                  }}
                                >
                                  {`${posLabel} ×`}
                                </button>
                              );
                            })
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {unassignedPosIds.length > 0 && (
                  <div class="sp-poss-items-list">
                    {unassignedPosIds.map((pid) => {
                      const posDef = posById.get(pid);
                      const posLabel = posDef?.name ?? pid;
                      const iconUrl = posDef?.assetRefs?.icon
                        ? assetMap[posDef.assetRefs.icon]
                        : undefined;
                      return (
                        <div key={pid} class="sp-poss-item-card">
                          <div style="display:flex;align-items:center;gap:6px;">
                            {iconUrl !== undefined && (
                              <img src={iconUrl} alt="" aria-hidden="true" width="18" height="18" />
                            )}
                            <strong style="font-size:12px;">{posLabel}</strong>
                            {posDef?.classificationByProfile?.faq !== undefined && (
                              <span class="sp-pill">{posDef.classificationByProfile.faq}</span>
                            )}
                          </div>
                          {posDef?.description !== undefined && (
                            <div class="sp-muted" style="font-size:11px;">
                              {posDef.description}
                            </div>
                          )}
                          <div class="sp-chip-row">
                            {ctxOpIds.map((opId) => {
                              const opName = charById.get(opId)?.name ?? opId;
                              return (
                                <button
                                  key={opId}
                                  type="button"
                                  class="sp-btn-xs"
                                  onClick={() => {
                                    setComposedState((prev) =>
                                      selectComposedOption(
                                        prev,
                                        "assign_possessions",
                                        `assign_${pid}_to_${opId}`,
                                        `Assign ${posLabel} to ${opName}`,
                                        { assignments: { ...currentAssignments, [pid]: opId }, _done: false },
                                      ),
                                    );
                                  }}
                                >
                                  {`→ ${opName}`}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })()}

        {rejectionMessage !== null && rejectionMessage.length > 0 && (
          <div class="sp-alert-banner" role="alert" data-testid="drawer-rejection-banner">
            <span class="sp-alert-icon" aria-hidden="true">!</span>
            <div>{rejectionMessage}</div>
          </div>
        )}

        {/* Live LegalActionSet Controls (Enumerated or Composed ActionBuilder) */}
        {liveResolution !== null && liveResolution.mode === "enumerated" && (
          <fieldset class="sp-section" aria-label="Legal Actions">
            <legend style="font-weight:700;">Choose Legal Action</legend>
            <div style="display:flex;flex-direction:column;gap:6px;" data-testid="live-legal-options">
              {liveResolution.actions.map((action, idx) => (
                <button
                  key={`${action.kind}_${idx}`}
                  type="button"
                  class={liveResolution.selectedIdx === idx ? "sp-btn-active" : ""}
                  aria-pressed={liveResolution.selectedIdx === idx}
                  onClick={() => setSelectedEnumeratedIdx(idx)}
                >
                  {formatLegalActionLabel(action, catalog, observed)}
                </button>
              ))}
            </div>
          </fieldset>
        )}

        {liveResolution !== null && liveResolution.mode === "composed" && (
          <fieldset class="sp-section" aria-label="Legal Options">
            <legend style="font-weight:700;">{`Options (${liveResolution.desc.step})`}</legend>
            {composedState.history.length > 0 && (
              <div class="sp-chip-row" data-testid="composed-draft-summary">
                {composedState.history.map((entry, idx) => (
                  <span key={`${entry.step}_${entry.optionId}_${idx}`} class="sp-pill">
                    {`${idx + 1}. ${entry.optionLabel}`}
                  </span>
                ))}
              </div>
            )}
            {liveResolution.desc.options.length > 0 ? (
              <div style="display:flex;flex-direction:column;gap:6px;" data-testid="live-legal-options">
                {liveResolution.desc.options.map((opt) => {
                  const isSelected = liveResolution.activeOptionId === opt.id;
                  const displayLabel = formatComposedOptionLabel(opt, observed, catalog);
                  return (
                    <div key={opt.id} style="display:flex;flex-direction:column;gap:2px;">
                      <button
                        type="button"
                        class={isSelected ? "sp-btn-active" : ""}
                        aria-pressed={isSelected}
                        disabled={!opt.enabled}
                        onClick={() => {
                          const step = liveResolution.desc.step;
                          setComposedState((prev) =>
                            selectComposedOption(prev, step, opt.id, displayLabel, opt.data),
                          );
                        }}
                      >
                        {displayLabel}
                      </button>
                      {!opt.enabled && opt.disabledReason !== undefined && (
                        <span class="sp-muted">{opt.disabledReason}</span>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div class="sp-muted" data-testid="live-legal-ready">
                {liveResolution.canCommit
                  ? "Draft ready to commit. Use Back or Reset Draft to change your choice."
                  : liveResolution.commitDisabledReason ?? "No additional options for this step."}
              </div>
            )}
            {(liveResolution.canStepBack || liveResolution.hasDraftSteps) && (
              <div class="sp-chip-row" style="margin-top:6px;" data-testid="composed-draft-controls">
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
          </fieldset>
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
              <button
                type="button"
                disabled
                aria-describedby="sp-disabled-h2h-reason"
              >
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
                <option value="short_with_unlocker">2 steps short · Coup/Diplomacy active</option>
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
            <button
              type="button"
              onClick={() => setBonusOrder((prev) => [...prev].reverse())}
            >
              Swap Bonus Draw Order
            </button>
            {bonusOrderReorderedWarning && (
              <div class="sp-alert-banner" role="alert">
                <span class="sp-alert-icon" aria-hidden="true">!</span>
                <div>
                  <strong>Order Warning:</strong> Start Rebellion (R) is scheduled before Diplomacy (D).
                  R drawn before loyalty reaches Unrest is not counted.
                </div>
              </div>
            )}
          </section>
        )}

        {/* Inline Item Declaration Panel */}
        {presentation.inlineItemPanel && (!isLiveMode || uniqueOwnedItems.length > 0) && (
          <section class="sp-section" aria-label="Inline Item Declaration Panel">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
              <h4>Declare Personal Items</h4>
              <span class="sp-private-badge">Only you can see this</span>
            </div>
            {uniqueOwnedItems.length === 0 ? (
              <div class="sp-muted">No undeclared personal items held by your seat.</div>
            ) : (
              uniqueOwnedItems.map((itemId) => {
                const posDef = posById.get(itemId);
                const iconUrl = posDef?.assetRefs?.icon ? assetMap[posDef.assetRefs.icon] : undefined;
                return (
                  <Tooltip
                    key={itemId}
                    content={posDef ? buildPossessionTooltip(posDef) : null}
                    enabled={tooltipsEnabled}
                  >
                    <label
                      style="display:flex;align-items:center;gap:8px;min-height:36px;cursor:pointer;"
                    >
                      <input
                        type="checkbox"
                        checked={effectiveSelectedItems.includes(itemId)}
                        onChange={() => toggleItem(itemId)}
                      />
                      {iconUrl !== undefined && (
                        <img src={iconUrl} alt="" aria-hidden="true" width="18" height="18" />
                      )}
                      <span>{itemNameById.get(itemId) ?? itemId}</span>
                    </label>
                  </Tooltip>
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
                onChange={(e) =>
                  onToggleSuppressItemTrigger(
                    triggerId,
                    (e.currentTarget as HTMLInputElement).checked,
                  )
                }
              />
              <span>{"Don't ask again this turn"}</span>
            </label>
            <div class="sp-muted">
              Explicit player preference only — never inferred from your holdings.
            </div>
          </section>
        )}

        {/* 5-Part Odds Card */}
        <OddsCard
          model={previewModel}
          viewerRole={observed.viewerRole}
          onCommit={() => void handleCommit()}
        />

        {!isLiveMode && presentation.passLabel !== null && (
          <button
            type="button"
            disabled={!inputUnlocked || submitting}
            onClick={async () => {
              if (!inputUnlocked || submitting) {
                return;
              }
              setSubmitting(true);
              try {
                const accepted = await Promise.resolve(
                  onSubmitAction({
                    kind: prompt.kind,
                    payload: {
                      pass: true,
                      summary: `${presentation.passLabel} (${prompt.kind})`,
                    },
                  }),
                );
                if (accepted !== false) {
                  onClose();
                }
              } finally {
                setSubmitting(false);
              }
            }}
          >
            {presentation.passLabel}
          </button>
        )}
      </div>
    </div>
  );
}
