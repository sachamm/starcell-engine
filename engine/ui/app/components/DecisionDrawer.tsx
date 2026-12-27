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
import {
  applyComposedOptionStep,
  buildLiveOddsCard,
  formatLegalActionLabel,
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
import { OddsCard } from "./OddsCard.js";

export interface DecisionDrawerProps {
  readonly open: boolean;
  readonly prompt: VisiblePrompt | null;
  readonly observed: ObservedState;
  readonly catalog: PublicCatalog;
  readonly legal?: LegalActionSet | null;
  readonly queries?: RulesQuerySet | null;
  readonly inputUnlocked: boolean;
  readonly suppressedItemTriggers: ReadonlySet<string>;
  readonly onToggleSuppressItemTrigger: (triggerId: string, suppressed: boolean) => void;
  readonly onSubmitAction: (action: GameAction) => void;
  readonly onClose: () => void;
  readonly returnFocusEl: HTMLElement | null;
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
}: DecisionDrawerProps) {
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const [selectedItems, setSelectedItems] = useState<string[]>(["item_personal_shield"]);
  const [selectedMode, setSelectedMode] = useState<"firefight" | "hand_to_hand">("firefight");
  const [bonusOrder, setBonusOrder] = useState<string[]>(["D", "R"]);
  const [continueVariant, setContinueVariant] = useState<
    "unlock_draws" | "unlock_no_draws" | "short_no_unlocker" | "short_with_unlocker"
  >("unlock_draws");

  // Live legal action selection state (reset whenever promptId changes)
  const [selectedEnumeratedIdx, setSelectedEnumeratedIdx] = useState<number>(0);
  const [composedDraft, setComposedDraft] = useState<Record<string, unknown>>({});
  const [selectedByStep, setSelectedByStep] = useState<Readonly<Record<string, string>>>({});

  useEffect(() => {
    setSelectedEnumeratedIdx(0);
    setComposedDraft({});
    setSelectedByStep({});
  }, [prompt?.promptId]);

  // Focus trap & return on close (Gate J accessibility)
  useEffect(() => {
    if (!open) {
      if (returnFocusEl !== null) {
        returnFocusEl.focus();
      }
      return;
    }
    const container = drawerRef.current;
    if (container === null) {
      return;
    }
    const focusables = container.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
    );
    focusables[0]?.focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== "Tab") {
        return;
      }
      const list = Array.from(
        container.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
        ),
      );
      if (list.length === 0) {
        return;
      }
      const active = document.activeElement as HTMLElement | null;
      const idx = active !== null ? list.indexOf(active) : -1;
      e.preventDefault();
      if (e.shiftKey) {
        const prevIdx = idx <= 0 ? list.length - 1 : idx - 1;
        list[prevIdx]?.focus();
      } else {
        const nextIdx = idx < 0 || idx >= list.length - 1 ? 0 : idx + 1;
        list[nextIdx]?.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, onClose, returnFocusEl]);

  const liveResolution = useMemo(() => {
    if (legal === null || prompt === null) {
      return null;
    }
    if (legal.mode === "enumerated") {
      const safeIdx =
        selectedEnumeratedIdx >= 0 && selectedEnumeratedIdx < legal.actions.length
          ? selectedEnumeratedIdx
          : 0;
      const action = legal.actions[safeIdx] ?? null;
      return {
        mode: "enumerated" as const,
        actions: legal.actions,
        selectedIdx: safeIdx,
        action,
        canCommit: action !== null,
        commitDisabledReason: action === null ? "No legal action available." : null,
        draft: action?.payload ?? {},
      };
    }

    const baseDesc = legal.builder.describe(composedDraft);
    const activeOptionId = selectedByStep[baseDesc.step] ?? null;
    let effectiveDraft: Record<string, unknown> = composedDraft;
    if (activeOptionId === null && !baseDesc.canCommit) {
      const firstEnabled = baseDesc.options.find((o) => o.enabled);
      if (firstEnabled !== undefined) {
        effectiveDraft = applyComposedOptionStep(
          composedDraft,
          baseDesc.step,
          firstEnabled.id,
          firstEnabled.data,
        );
      }
    }
    const desc = legal.builder.describe(effectiveDraft);
    const builtAction = desc.canCommit ? legal.builder.build(effectiveDraft) : null;
    return {
      mode: "composed" as const,
      desc,
      activeOptionId: selectedByStep[desc.step] ?? null,
      hasDraftSteps: Object.keys(composedDraft).length > 0,
      action: builtAction,
      canCommit: desc.canCommit && builtAction !== null,
      commitDisabledReason: desc.commitDisabledReason ?? null,
      draft: effectiveDraft,
    };
  }, [legal, prompt, selectedEnumeratedIdx, composedDraft, selectedByStep]);

  if (!open || prompt === null) {
    return null;
  }

  const presentation = getDecisionPresentation(prompt.kind);
  const copy = getDecisionCopy(prompt.kind);
  const isLiveMode = legal !== null;
  const triggerId =
    typeof prompt.context["triggerId"] === "string"
      ? prompt.context["triggerId"]
      : "default_trigger";
  const isSuppressed = suppressedItemTriggers.has(triggerId);

  const ownedItems = (observed.planets ?? [])
    .flatMap((p) => p.environs.flatMap((e) => e.operatives))
    .filter((op) => op.role === observed.viewerRole && op.ownedPossessionIds !== null)
    .flatMap((op) => op.ownedPossessionIds ?? []);

  const uniqueOwnedItems = [...new Set(ownedItems)];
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

  const previewModel =
    isLiveMode && queries !== null
      ? buildLiveOddsCard(
          prompt,
          observed,
          catalog,
          queries,
          liveResolution?.draft ?? {},
          liveResolution?.action ?? null,
          copy.commitLabel,
          Boolean(liveResolution?.canCommit && inputUnlocked),
          liveResolution?.commitDisabledReason ?? null,
        )
      : buildFixturePreviewModelForPrompt(
          prompt,
          selectedItems,
          copy.commitLabel,
          continueVariant,
        );

  const handleCommit = () => {
    if (!inputUnlocked) {
      return;
    }
    if (isLiveMode) {
      const action = liveResolution?.action;
      if (action === null || action === undefined) {
        return;
      }
      onSubmitAction(action);
      onClose();
      return;
    }
    onSubmitAction({
      kind: prompt.kind,
      payload: {
        declaredItems: selectedItems,
        mode: selectedMode,
        bonusOrder,
        summary: `${copy.commitLabel} (${prompt.kind})`,
      },
    });
    onClose();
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
          <button type="button" onClick={onClose} aria-label="Close decision drawer">
            Close
          </button>
        </header>

        <p style="margin:0;">{copy.description}</p>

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
                  {formatLegalActionLabel(action, catalog)}
                </button>
              ))}
            </div>
          </fieldset>
        )}

        {liveResolution !== null && liveResolution.mode === "composed" && liveResolution.desc.options.length > 0 && (
          <fieldset class="sp-section" aria-label="Legal Options">
            <legend style="font-weight:700;">{`Options (${liveResolution.desc.step})`}</legend>
            <div style="display:flex;flex-direction:column;gap:6px;" data-testid="live-legal-options">
              {liveResolution.desc.options.map((opt) => {
                const isSelected = liveResolution.activeOptionId === opt.id;
                return (
                  <div key={opt.id} style="display:flex;flex-direction:column;gap:2px;">
                    <button
                      type="button"
                      class={isSelected ? "sp-btn-active" : ""}
                      aria-pressed={isSelected}
                      disabled={!opt.enabled}
                      onClick={() => {
                        const step = liveResolution.desc.step;
                        setSelectedByStep((prev) => ({ ...prev, [step]: opt.id }));
                        setComposedDraft((prev) =>
                          applyComposedOptionStep(prev, step, opt.id, opt.data),
                        );
                      }}
                    >
                      {opt.label}
                    </button>
                    {!opt.enabled && opt.disabledReason !== undefined && (
                      <span class="sp-muted">{opt.disabledReason}</span>
                    )}
                  </div>
                );
              })}
              {liveResolution.hasDraftSteps && (
                <button
                  type="button"
                  onClick={() => {
                    setComposedDraft({});
                    setSelectedByStep({});
                  }}
                >
                  Reset Selection
                </button>
              )}
            </div>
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
        {presentation.inlineItemPanel && (
          <section class="sp-section" aria-label="Inline Item Declaration Panel">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
              <h4>Declare Personal Items</h4>
              <span class="sp-private-badge">Only you can see this</span>
            </div>
            {uniqueOwnedItems.length === 0 ? (
              <div class="sp-muted">No undeclared personal items held by your seat.</div>
            ) : (
              uniqueOwnedItems.map((itemId) => (
                <label
                  key={itemId}
                  style="display:flex;align-items:center;gap:8px;min-height:36px;cursor:pointer;"
                >
                  <input
                    type="checkbox"
                    checked={selectedItems.includes(itemId)}
                    onChange={() => toggleItem(itemId)}
                  />
                  <span>{itemNameById.get(itemId) ?? itemId}</span>
                </label>
              ))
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
          onCommit={handleCommit}
        />

        {!isLiveMode && presentation.passLabel !== null && (
          <button
            type="button"
            disabled={!inputUnlocked}
            onClick={() => {
              onSubmitAction({
                kind: prompt.kind,
                payload: {
                  pass: true,
                  summary: `${presentation.passLabel} (${prompt.kind})`,
                },
              });
              onClose();
            }}
          >
            {presentation.passLabel}
          </button>
        )}
      </div>
    </div>
  );
}
