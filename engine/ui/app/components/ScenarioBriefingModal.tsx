import { ScenarioArt } from "./Artwork.js";
import { useRef } from "preact/hooks";
import type { PublicScenarioSummary } from "../../../core/catalog.js";
import type { Role } from "../../../core/client.js";
import { useModalFocusTrap } from "./useModalFocusTrap.js";

export interface ScenarioBriefingModalProps {
  readonly open: boolean;
  readonly scenario: PublicScenarioSummary | null;
  readonly role: Role;
  readonly factionName: string;
  readonly assetMap: Readonly<Record<string, string>>;
  readonly tutorialEnabled: boolean;
  readonly onDeploy: (withTutorial: boolean) => void;
  readonly onClose: () => void;
}

export function ScenarioBriefingModal({
  open,
  scenario,
  role,
  factionName,
  assetMap,
  tutorialEnabled: requestedTutorial,
  onDeploy,
  onClose,
}: ScenarioBriefingModalProps) {
  const modalRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap(open && scenario !== null, modalRef, onClose, null, null);

  if (!open || scenario === null) {
    return null;
  }

  const tutorialEnabled = scenario.tier === "star_system" && requestedTutorial;
  const artPath = scenario.assetRefs?.briefingArt;
  const artUrl = artPath !== undefined ? assetMap[artPath] : undefined;
  const briefing = scenario.briefing;

  return (
    <div
      class="sp-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={modalRef}
        class="sp-modal sp-modal-wide sp-launch-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sp-briefing-title"
        data-testid="scenario-briefing-modal"
      >
        <header class="sp-launch-heading">
          <div>
            <div class="sp-launch-label">Operation Dossier · {scenario.tier === "province" ? "Tier 2 Province" : scenario.tier === "galactic" ? "Tier 3 Galactic" : "Tier 1 Star System"}</div>
            <h2 id="sp-briefing-title">
              {scenario.name}
            </h2>
          </div>
          <button type="button" onClick={onClose}>
            Back
          </button>
        </header>

        <div class="sp-launch-story">
          <ScenarioArt banner tutorial={!!scenario.recommendedTutorial} original={artUrl} />

          <div>
            <div class="sp-chip-row">
              <span class={role === "insurgent" ? "sp-chip sp-chip-insurgent" : "sp-chip sp-chip-hegemony"}>
                {`Commanding: ${factionName}`}
              </span>
              <span class="sp-pill">{`Turn Limit: ${scenario.turnLimit}`}</span>
              {scenario.estimatedMinutes !== undefined && (
                <span class="sp-pill">{scenario.estimatedMinutes}</span>
              )}
              {scenario.difficultyLabel !== undefined && (
                <span class="sp-pill">{scenario.difficultyLabel}</span>
              )}
            </div>

            <p style="margin:0;line-height:1.5;">
              {briefing?.summary ?? scenario.description ?? "Deploy your forces and secure operational control."}
            </p>
          </div>
        </div>

        <div class="sp-briefing-objectives" data-role={role}>
          <section>
            <h3>Your Victory Objective</h3>
            <p>
              {role === "insurgent"
                ? (briefing?.insurgentObjective ?? "Shift planetary loyalties to Unrest and ignite rebellions before the Turn Limit.")
                : (briefing?.hegemonyObjective ?? "Suppress rebellions, hunt detected operatives, and hold VP below threshold.")}
            </p>
          </section>
          <section>
            <h3>Opposing Objective</h3>
            <p class="sp-muted">
              {role === "insurgent"
                ? (briefing?.hegemonyObjective ?? "Keep Insurgent VP below the target at the turn limit.")
                : (briefing?.insurgentObjective ?? "Reach the VP target at the turn limit.")}
            </p>
          </section>
        </div>

        {briefing?.historicalNote !== undefined && (
          <div class="sp-muted" style="font-style:italic;">
            {briefing.historicalNote}
          </div>
        )}

        <footer class="sp-launch-footer">
          {scenario.tier === "star_system" && !tutorialEnabled && (
            <button type="button" onClick={() => onDeploy(true)}>
              Deploy with Guided Tutorial
            </button>
          )}
          <button
            type="button"
            class="sp-btn-primary"
            data-role={role}
            onClick={() => onDeploy(tutorialEnabled)}
          >
            {tutorialEnabled ? "Deploy with Guided Tutorial" : "Deploy Forces"}
          </button>
        </footer>
      </div>
    </div>
  );
}
