import type { ObservedState, PublicCatalog, VisiblePrompt } from "../../../core/client.js";
import {
  missedLessons,
  buildLiveTutorialActionHint,
  TUTORIAL_CHAPTERS,
  type TutorialState,
} from "../../view-model/tutorial.js";

export interface TutorialOverlayProps {
  readonly state: TutorialState;
  readonly observed: ObservedState | null;
  readonly activePrompt: VisiblePrompt | null;
  readonly catalog: PublicCatalog | null;
  readonly announcementVerbosity?: "minimal" | "standard" | "verbose";
  readonly onPrev: () => void;
  readonly onNext: () => void;
  readonly onToggleMinimize: () => void;
  readonly onExit: () => void;
  readonly onFinish: () => void;
}

/**
 * Non-blocking Guided Tutorial Coach overlay covering the complete Star System ruleset.
 * Uses strictly public/viewer-owned facts (zero hidden information leaks).
 */
export function TutorialOverlay({
  state,
  observed,
  activePrompt,
  catalog,
  announcementVerbosity = "standard",
  onPrev,
  onNext,
  onToggleMinimize,
  onExit,
  onFinish,
}: TutorialOverlayProps) {
  if (!state.enabled) {
    return null;
  }

  const chapter = TUTORIAL_CHAPTERS[state.chapterIndex] ?? TUTORIAL_CHAPTERS[0]!;
  const recap = !state.autoFollow && chapter.id === "lifecycle_victory";
  const examples = recap ? missedLessons(state) : [];
  const orbital = chapter.id === "setup_forces" && activePrompt?.kind === "setup.placeForces" &&
    !observed?.planets?.some(p => p.actualController === observed.viewerRole);
  const liveHint = buildLiveTutorialActionHint(observed, activePrompt, catalog);
  const roleTip =
    observed !== null ? chapter.tipByRole?.[observed.viewerRole] : undefined;

  if (state.minimized) {
    return (
      <div class="sp-tutorial-pill" data-testid="tutorial-minimized">
        <button
          type="button"
          class="sp-btn-active"
          onClick={onToggleMinimize}
        >
          {`Tutorial ${chapter.number}/${TUTORIAL_CHAPTERS.length}: ${chapter.title}`}
        </button>
        <button type="button" aria-label="Exit Tutorial" onClick={onExit}>
          ×
        </button>
      </div>
    );
  }

  return (
    <aside
      class="sp-tutorial-coach"
      role="region"
      aria-label={`Guided Tutorial Step ${chapter.number} of ${TUTORIAL_CHAPTERS.length}: ${chapter.title}`}
      data-testid="tutorial-overlay"
      data-chapter-id={chapter.id}
    >
      <header class="sp-tutorial-header">
        <div>
          <div class="sp-role-label" style="color:var(--sp-gold);">
            {`Guided Tutorial · Topic ${chapter.number} of ${TUTORIAL_CHAPTERS.length}`}
          </div>
          <h3 class="sp-tutorial-title">{recap ? "Tutorial wrap-up" : chapter.title}</h3>
        </div>
        <div style="display:flex;gap:4px;">
          <button
            type="button"
            class="sp-btn-xs"
            aria-label="Minimize Tutorial"
            onClick={onToggleMinimize}
          >
            _
          </button>
          <button
            type="button"
            class="sp-btn-xs"
            aria-label="Exit Tutorial"
            onClick={onExit}
          >
            Skip
          </button>
        </div>
      </header>

      <div class="sp-tutorial-progress" aria-hidden="true">
        {TUTORIAL_CHAPTERS.map((ch, idx) => (
          <span
            key={ch.id}
            class={`sp-tutorial-dot${idx === state.chapterIndex ? " sp-active" : state.visitedChapterIds.includes(ch.id) ? " sp-done" : ""}`}
          />
        ))}
      </div>

      <div
        class="sp-tutorial-livehint"
        aria-live={announcementVerbosity === "minimal" ? "off" : "polite"}
        aria-atomic={announcementVerbosity === "verbose" ? "true" : undefined}
      >
        <strong>{recap ? "Finish Tutorial" : "Right now"} · </strong>
        {recap ? (observed?.phase === "game_over" ? "Review the examples below, then finish to record completion."
          : "Finish to play on your own, or keep playing with guidance.") : liveHint}
      </div>
      {recap && examples.length > 0 && (
        <section data-testid="tutorial-practice">
          <strong>Practice examples · no effect on play</strong>
          {examples.map(text => <p key={text}>{text}</p>)}
        </section>
      )}
      {orbital ? (
        <p>With no controlled worlds, your operatives start in space. Military units stay in reserve.</p>
      ) : (
        <>
          <p class="sp-tutorial-summary">{chapter.summary}</p>
          <div class="sp-tutorial-keyrule"><strong>Key rule · </strong>{chapter.keyRule}</div>
          <ul class="sp-tutorial-bullets">
            {chapter.bulletPoints.map(pt => <li key={pt}>{pt}</li>)}
          </ul>
        </>
      )}

      {roleTip !== undefined && (
        <div class="sp-muted" style="font-size:11.5px;">
          <strong>Faction Tip:</strong> {roleTip}
        </div>
      )}

      <footer class="sp-tutorial-footer">
        <button
          type="button"
          class="sp-btn-xs"
          disabled={state.chapterIndex === 0}
          onClick={onPrev}
        >
          ← Previous
        </button>
        <span class="sp-muted" style="font-size:11px;">
          {`${chapter.number}/${TUTORIAL_CHAPTERS.length}`}
        </span>
        {state.chapterIndex < TUTORIAL_CHAPTERS.length - 1 ? (
          <button
            type="button"
            class="sp-btn-xs sp-btn-primary"
            onClick={onNext}
          >
            Next topic →
          </button>
        ) : (
          <button
            type="button"
            class="sp-btn-xs sp-btn-primary"
            onClick={onFinish}
          >
            Finish Tutorial
          </button>
        )}
      </footer>
    </aside>
  );
}
