import { useState } from "preact/hooks";
import type { CampaignPack } from "../../../core/campaign.js";
import type { SaveSlotMetadata } from "../../view-model/save-slots.js";

export interface HomeScreenProps {
  readonly campaign: CampaignPack;
  readonly assetMap: Readonly<Record<string, string>>;
  readonly autosave: SaveSlotMetadata | null;
  readonly tutorialCompleted: boolean;
  readonly isDesktopApp: boolean;
  readonly onStartTutorial: () => void;
  readonly onContinueAutosave: () => void;
  readonly onNewOperation: () => void;
  readonly onLoadOperation: () => void;
  readonly onOpenCodex: () => void;
  readonly onOpenSettings: () => void;
  readonly onQuitDesktop?: () => void;
}

export function HomeScreen({
  campaign,
  assetMap,
  autosave,
  tutorialCompleted,
  isDesktopApp,
  onStartTutorial,
  onContinueAutosave,
  onNewOperation,
  onLoadOperation,
  onOpenCodex,
  onOpenSettings,
  onQuitDesktop,
}: HomeScreenProps) {
  const [showCredits, setShowCredits] = useState(false);

  const keyArtPath = campaign.manifest.assetRefs?.titleKeyArt;
  const keyArtUrl = keyArtPath !== undefined ? assetMap[keyArtPath] : undefined;
  const insFaction = campaign.factions.factions.find((f) => f.role === "insurgent");
  const hegFaction = campaign.factions.factions.find((f) => f.role === "hegemony");
  const insCrest = insFaction?.assetRefs?.crest ? assetMap[insFaction.assetRefs.crest] : undefined;
  const hegCrest = hegFaction?.assetRefs?.crest ? assetMap[hegFaction.assetRefs.crest] : undefined;

  return (
    <main class="sp-home-screen" aria-label={`${campaign.manifest.name} Main Menu`} data-testid="home-screen">
      {keyArtUrl !== undefined && (
        <img
          src={keyArtUrl}
          alt=""
          aria-hidden="true"
          class="sp-home-keyart"
        />
      )}
      <div class="sp-home-scrim" aria-hidden="true" />

      <div class="sp-home-content">
        <div class="sp-home-hero">
          <div class="sp-home-edition-row">
            <span class="sp-edition-badge">Star System Edition · v{campaign.manifest.version}</span>
            <span class="sp-pill">Tiers 2–3 &amp; Variants Roadmap Included</span>
          </div>

          <div class="sp-home-crests">
            {insCrest !== undefined && (
              <img src={insCrest} alt={`${insFaction?.name ?? "Insurgent"} crest`} class="sp-home-crest" />
            )}
            {hegCrest !== undefined && (
              <img src={hegCrest} alt={`${hegFaction?.name ?? "Hegemony"} crest`} class="sp-home-crest" />
            )}
          </div>

          <h1 class="sp-home-title">{campaign.manifest.name}</h1>
          <p class="sp-home-subtitle">
            {campaign.manifest.description ??
              campaign.manifest.subtitle ??
              "Asymmetric interstellar insurgency strategy powered by Starcell Engine."}
          </p>

          <div class="sp-home-actions" role="navigation" aria-label="Main menu actions">
            <button
              type="button"
              class="sp-btn-primary sp-home-btn-lg"
              data-role="insurgent"
              onClick={onStartTutorial}
            >
              <span>Guided Tutorial</span>
              <span class="sp-home-btn-tag">
                {tutorialCompleted ? "Replay" : "Recommended"}
              </span>
            </button>

            {autosave !== null && (
              <button
                type="button"
                class="sp-home-btn-lg"
                onClick={onContinueAutosave}
              >
                <span>Continue Operation</span>
                <span class="sp-muted" style="font-size:11px;">
                  {`${autosave.scenarioName} · T${autosave.turn}/${autosave.turnLimit}`}
                </span>
              </button>
            )}

            <button
              type="button"
              class="sp-home-btn-lg"
              onClick={onNewOperation}
            >
              New Operation
            </button>

            <div class="sp-home-actions-row">
              <button type="button" onClick={onLoadOperation}>
                Load Save
              </button>
              <button type="button" onClick={onOpenCodex}>
                Field Manual &amp; Codex
              </button>
              <button type="button" onClick={onOpenSettings}>
                Settings
              </button>
              <button type="button" onClick={() => setShowCredits((v) => !v)}>
                {showCredits ? "Hide Credits" : "Credits"}
              </button>
              {isDesktopApp && onQuitDesktop !== undefined && (
                <button type="button" onClick={onQuitDesktop}>
                  Quit
                </button>
              )}
            </div>
          </div>

          {showCredits && (
            <section class="sp-section sp-home-credits" aria-label="Credits and licensing">
              <h4>Credits &amp; Clean-Room Guarantee</h4>
              <p class="sp-muted" style="margin:0;">
                {`${campaign.manifest.name} (${campaign.manifest.license}) · Built on Starcell Engine (MIT). 100% original setting, prose, procedural audio, and sanitized vector artwork. Zero third-party assets or trademarks.`}
              </p>
            </section>
          )}
        </div>

        <aside class="sp-home-factions" aria-label="Playable factions overview">
          {insFaction !== undefined && (
            <article class="sp-home-faction-card sp-home-faction-ins">
              <div style="display:flex;align-items:center;gap:10px;">
                {insCrest !== undefined && <img src={insCrest} alt="" aria-hidden="true" width="36" height="36" />}
                <div>
                  <div class="sp-role-label">Insurgent</div>
                  <strong>{insFaction.name}</strong>
                </div>
              </div>
              <p class="sp-muted" style="margin:0;font-size:12px;">
                {insFaction.playstyleSummary ?? insFaction.description ?? "Covert operations and popular uprisings."}
              </p>
            </article>
          )}

          {hegFaction !== undefined && (
            <article class="sp-home-faction-card sp-home-faction-heg">
              <div style="display:flex;align-items:center;gap:10px;">
                {hegCrest !== undefined && <img src={hegCrest} alt="" aria-hidden="true" width="36" height="36" />}
                <div>
                  <div class="sp-role-label">Hegemony</div>
                  <strong>{hegFaction.name}</strong>
                </div>
              </div>
              <p class="sp-muted" style="margin:0;font-size:12px;">
                {hegFaction.playstyleSummary ?? hegFaction.description ?? "Orbital detection, security sweeps, and garrison control."}
              </p>
            </article>
          )}
        </aside>
      </div>
    </main>
  );
}
