import { Artwork } from "./Artwork.js";
import { useContext, useState } from "preact/hooks";
import type { CampaignManifest, FactionsDef } from "../../../core/campaign.js";
import type { PublicScenarioSummary } from "../../../core/catalog.js";
import type { SaveSlotMetadata } from "../../view-model/save-slots.js";

export interface HomeScreenProps {
  readonly campaign: { readonly manifest: CampaignManifest; readonly factions: FactionsDef };
  readonly scenarios?: readonly PublicScenarioSummary[];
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
  campaign, scenarios,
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

  const original = campaign.manifest.assetRefs?.titleKeyArt;
  const keyArtUrl = useContext(Artwork) === null && original && assetMap[original] ? assetMap[original] : new URL("../../media/horizon.webp", import.meta.url).href;
  // Public packs carry summaries directly. Legacy callers may pass them separately.
  const summaries = scenarios ?? ("scenarios" in campaign && Array.isArray(campaign.scenarios)
    ? campaign.scenarios.filter((s): s is PublicScenarioSummary => typeof s?.playable === "boolean")
    : []);
  const playable = summaries.length ? summaries.filter(s => s.playable) : undefined;
  const tutorialAvailable = !playable || playable.some(s => s.tier === "star_system");
  const recommendTutorial = autosave === null && !tutorialCompleted;

  return (
    <main class="sp-home-screen" aria-label={`${campaign.manifest.name} Main Menu`} data-testid="home-screen">
      <img src={keyArtUrl} alt="" class="sp-home-keyart" />
      <div class="sp-home-scrim" aria-hidden="true" />

      <div class="sp-home-content">
        <div class="sp-home-hero">
          <div class="sp-launch-label">{playable?.some(s => s.tier === "province") ? "Province" : "Star System"} Edition · v{campaign.manifest.version}</div>
          <h1 class="sp-home-title">{campaign.manifest.name}</h1>
          <p class="sp-home-subtitle">
            {campaign.manifest.description ??
              campaign.manifest.subtitle ??
              "Asymmetric interstellar insurgency strategy powered by Starcell Engine."}
          </p>

          <div class="sp-home-actions" role="navigation" aria-label="Main menu actions">
            {autosave !== null && (
              <button type="button" class="sp-home-btn-lg sp-btn-primary" onClick={onContinueAutosave}>
                <span>Continue Operation</span>
                <span class="sp-home-btn-tag">
                  {autosave.scenarioName} · T{autosave.turn}/{autosave.turnLimit}
                </span>
              </button>
            )}
            {tutorialAvailable && <button
              type="button"
              class={recommendTutorial ? "sp-home-btn-lg sp-btn-primary" : "sp-home-btn-lg"}
              onClick={onStartTutorial}
            >
              <span>Guided Tutorial</span>
              <span class="sp-home-btn-tag">{tutorialCompleted ? "Replay" : "Recommended"}</span>
            </button>}
            <button
              type="button"
              class={(!tutorialAvailable || tutorialCompleted) && autosave === null ? "sp-home-btn-lg sp-btn-primary" : "sp-home-btn-lg"}
              onClick={onNewOperation}
            >
              New Operation <span aria-hidden="true">→</span>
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
              <button type="button" aria-expanded={showCredits} onClick={() => setShowCredits((v) => !v)}>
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
                {`${campaign.manifest.name} (${campaign.manifest.license}) · Built on Starcell Engine (MIT). Original campaign art, generated portraits and landscapes. Original score · First Light, Outer Patrol, Night Signal.`}
              </p>
            </section>
          )}
        </div>

        <aside class="sp-home-factions" aria-label="Playable factions overview">
          {campaign.factions.factions.map((faction) => {
            const crest = faction.assetRefs?.crest ? assetMap[faction.assetRefs.crest] : undefined;
            const insurgent = faction.role === "insurgent";
            return (
              <article class="sp-home-faction-card" key={faction.role} data-role={faction.role}>
                {crest && <img src={crest} alt="" width="52" height="52" />}
                <div>
                  <div class="sp-launch-label">{insurgent ? "Insurgent" : "Hegemony"}</div>
                  <h2>{faction.name}</h2>
                  <p class="sp-muted">
                    {faction.playstyleSummary ?? faction.description ??
                      (insurgent ? "Covert operations and popular uprisings." : "Orbital detection, security sweeps, and garrison control.")}
                  </p>
                </div>
              </article>
            );
          })}
        </aside>
      </div>
    </main>
  );
}
