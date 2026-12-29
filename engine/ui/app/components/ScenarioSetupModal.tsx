import { useEffect, useRef, useState } from "preact/hooks";
import type { CampaignPack } from "../../../core/campaign.js";
import type { PublicScenarioSummary } from "../../../core/catalog.js";
import type { Role } from "../../../core/client.js";
import type {
  StarSystemRulesetOverrides,
  UiAiDifficulty,
  UiAiPersonality,
  UiVariantMeta,
} from "../client-factory.js";
import { useModalFocusTrap } from "./useModalFocusTrap.js";

export interface ScenarioSetupConfig {
  readonly scenarioId: string;
  readonly role: Role;
  readonly aiDifficulty: UiAiDifficulty;
  readonly aiPersonality: UiAiPersonality;
  readonly seed: string;
  readonly tutorialEnabled: boolean;
  readonly rulesetOverrides: StarSystemRulesetOverrides;
}

export interface ScenarioSetupModalProps {
  readonly open: boolean;
  readonly campaign: CampaignPack;
  readonly scenarios: readonly PublicScenarioSummary[];
  readonly assetMap: Readonly<Record<string, string>>;
  readonly variantCatalog: readonly UiVariantMeta[];
  readonly initialConfig: ScenarioSetupConfig;
  readonly onProceedToBriefing: (config: ScenarioSetupConfig) => void;
  readonly onClose: () => void;
}

const DIFFICULTY_OPTIONS: readonly { readonly id: UiAiDifficulty; readonly label: string; readonly hint: string }[] = [
  { id: "novice", label: "Novice", hint: "Forgiving, ideal for learning" },
  { id: "standard", label: "Standard", hint: "Balanced tactical play" },
  { id: "veteran", label: "Veteran", hint: "Sharp, punishing opponent" },
  { id: "expert", label: "Expert", hint: "Zero-noise optimal evaluation" },
];

const PERSONALITY_LABELS: Readonly<Record<UiAiPersonality, string>> = {
  balanced: "Balanced Doctrine",
  iron_garrison: "Iron Garrison",
  hunter_killer: "Hunter-Killer",
  political_technocrat: "Political Technocrat",
  shadow_cell: "Shadow Cell",
  mass_uprising: "Mass Uprising",
  strike_vanguard: "Strike Vanguard",
};

export function ScenarioSetupModal({
  open,
  campaign,
  scenarios,
  assetMap,
  variantCatalog,
  initialConfig,
  onProceedToBriefing,
  onClose,
}: ScenarioSetupModalProps) {
  const modalRef = useRef<HTMLDivElement | null>(null);
  const [tierTab, setTierTab] = useState<"star_system" | "province" | "galactic">("star_system");
  const [scenarioId, setScenarioId] = useState<string>(initialConfig.scenarioId);
  const [role, setRole] = useState<Role>(initialConfig.role);
  const [aiDifficulty, setAiDifficulty] = useState<UiAiDifficulty>(initialConfig.aiDifficulty);
  const [aiPersonality, setAiPersonality] = useState<UiAiPersonality>(initialConfig.aiPersonality);
  const [seed, setSeed] = useState<string>(initialConfig.seed);
  const [tutorialEnabled, setTutorialEnabled] = useState<boolean>(initialConfig.tutorialEnabled);
  const [overrides, setOverrides] = useState<StarSystemRulesetOverrides>(initialConfig.rulesetOverrides);

  const wasOpenRef = useRef<boolean>(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setScenarioId(initialConfig.scenarioId);
      setRole(initialConfig.role);
      setAiDifficulty(initialConfig.aiDifficulty);
      setAiPersonality(initialConfig.aiPersonality);
      setSeed(initialConfig.seed);
      setTutorialEnabled(initialConfig.tutorialEnabled);
      setOverrides(initialConfig.rulesetOverrides);
    }
    wasOpenRef.current = open;
  }, [open, initialConfig]);

  useModalFocusTrap(open, modalRef, onClose, null, null);

  if (!open) {
    return null;
  }

  const insFaction = campaign.factions.factions.find((f) => f.role === "insurgent");
  const hegFaction = campaign.factions.factions.find((f) => f.role === "hegemony");
  const oppRole: Role = role === "insurgent" ? "hegemony" : "insurgent";
  const oppFaction = oppRole === "insurgent" ? insFaction : hegFaction;
  const oppPersonalities: readonly UiAiPersonality[] = Array.from(
    new Set<UiAiPersonality>([
      "balanced",
      ...((oppFaction?.aiPersonalityPresets ?? []) as readonly UiAiPersonality[]),
    ]),
  );

  const tierScenarios = scenarios.filter((s) => s.tier === tierTab);
  const playableStarSystemScenarios = scenarios.filter((s) => s.playable);
  const selectedScenario =
    playableStarSystemScenarios.find((s) => s.id === scenarioId) ?? playableStarSystemScenarios[0];

  const provMapPath =
    scenarios.find((s) => s.tier === "province")?.assetRefs?.scenarioMap ??
    campaign.galaxy.provinces?.[0]?.assetRefs?.provinceMap;
  const galMapPath = scenarios.find((s) => s.tier === "galactic")?.assetRefs?.scenarioMap;
  const provMapUrl = provMapPath ? assetMap[provMapPath] : undefined;
  const galMapUrl = galMapPath ? assetMap[galMapPath] : undefined;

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
        class="sp-modal sp-modal-xl"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sp-setup-title"
        data-testid="scenario-setup-modal"
      >
        <header style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
          <div>
            <div class="sp-role-label">Operation Setup</div>
            <h2 id="sp-setup-title" style="margin:0;font-size:19px;">
              {`${campaign.manifest.name} — Configure Match`}
            </h2>
          </div>
          <button type="button" onClick={onClose}>
            Back
          </button>
        </header>

        {/* Tier Selector Tabs */}
        <div class="sp-tabs" role="tablist" aria-label="Campaign tiers">
          <button
            type="button"
            role="tab"
            class="sp-tab"
            aria-selected={tierTab === "star_system"}
            onClick={() => setTierTab("star_system")}
          >
            Tier 1: Star System (Playable)
          </button>
          <button
            type="button"
            role="tab"
            class="sp-tab"
            aria-selected={tierTab === "province"}
            onClick={() => setTierTab("province")}
          >
            Tier 2: Province (Preview)
          </button>
          <button
            type="button"
            role="tab"
            class="sp-tab"
            aria-selected={tierTab === "galactic"}
            onClick={() => setTierTab("galactic")}
          >
            Tier 3: Galactic (Preview)
          </button>
        </div>

        {/* Scenario Cards */}
        <section class="sp-scenario-grid" aria-label="Scenarios">
          {tierTab === "province" && provMapUrl !== undefined && (
            <div class="sp-roadmap-banner">
              <img src={provMapUrl} alt="Province tier map preview" class="sp-roadmap-map" />
              <div>
                <span class="sp-edition-badge">Coming in Expansion</span>
                <p class="sp-muted" style="margin:6px 0 0 0;font-size:12px;">
                  Engine rules &amp; campaign data validated headless. Interactive UI coming next: hyperjumps,
                  orbital interception, raking fire, regional sovereigns, and relocatable Hidden HQ.
                </p>
              </div>
            </div>
          )}
          {tierTab === "galactic" && galMapUrl !== undefined && (
            <div class="sp-roadmap-banner">
              <img src={galMapUrl} alt="Galactic tier map preview" class="sp-roadmap-map" />
              <div>
                <span class="sp-edition-badge">Coming in Expansion</span>
                <p class="sp-muted" style="margin:6px 0 0 0;font-size:12px;">
                  Engine rules &amp; 32-system galaxy validated headless. Interactive UI coming next: taxation,
                  compulsory upkeep, Strategic Assignments, Planetary Secrets, Atrocities, and Fixed/Relocatable HQ.
                </p>
              </div>
            </div>
          )}

          {tierScenarios.map((scn) => {
            const art = scn.assetRefs?.briefingArt ? assetMap[scn.assetRefs.briefingArt] : undefined;
            const isSelected = scn.playable && scn.id === selectedScenario?.id;
            return (
              <article
                key={scn.id}
                class={`sp-scenario-card${isSelected ? " sp-selected" : ""}${scn.playable ? "" : " sp-scenario-locked"}`}
              >
                {art !== undefined && (
                  <img src={art} alt="" aria-hidden="true" class="sp-scenario-thumb" />
                )}
                <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:6px;">
                  <strong style="font-size:15px;">{scn.name}</strong>
                  {scn.recommendedTutorial ? (
                    <span class="sp-chip sp-chip-insurgent">Tutorial</span>
                  ) : !scn.playable ? (
                    <span class="sp-pill">Preview</span>
                  ) : null}
                </div>
                <div class="sp-chip-row">
                  <span class="sp-pill">{`${scn.turnLimit} Turns`}</span>
                  {scn.estimatedMinutes && <span class="sp-pill">{scn.estimatedMinutes}</span>}
                  {scn.hqMode !== "disabled" && <span class="sp-pill">{`HQ: ${scn.hqMode.replaceAll("_", " ")}`}</span>}
                </div>
                <p class="sp-muted" style="margin:0;font-size:12px;">
                  {scn.description ?? scn.briefing?.summary ?? "Scenario configuration ready."}
                </p>
                {scn.playable ? (
                  <button
                    type="button"
                    class={isSelected ? "sp-btn-active" : ""}
                    aria-pressed={isSelected}
                    onClick={() => setScenarioId(scn.id)}
                  >
                    {isSelected ? "Selected" : "Select Scenario"}
                  </button>
                ) : (
                  <span class="sp-muted" style="font-size:11px;font-weight:600;">
                    Roadmap Preview — Playable in Tier {scn.tier === "province" ? "2" : "3"} Release
                  </span>
                )}
              </article>
            );
          })}
          {tierScenarios.length === 0 && (
            <div class="sp-muted">No scenarios authored for this tier in the loaded pack.</div>
          )}
        </section>

        {/* Faction + AI Opponent Grid */}
        <div class="sp-setup-cols">
          <section class="sp-section" aria-label="Choose Faction">
            <h4>1. Choose Your Faction</h4>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
              {(["insurgent", "hegemony"] as const).map((r) => {
                const f = r === "insurgent" ? insFaction : hegFaction;
                const crest = f?.assetRefs?.crest ? assetMap[f.assetRefs.crest] : undefined;
                const active = role === r;
                return (
                  <button
                    key={r}
                    type="button"
                    class={`sp-faction-pick${active ? " sp-btn-active" : ""}`}
                    aria-pressed={active}
                    onClick={() => {
                      setRole(r);
                      setAiPersonality("balanced");
                    }}
                  >
                    <div style="display:flex;align-items:center;gap:6px;">
                      {crest !== undefined && <img src={crest} alt="" aria-hidden="true" width="24" height="24" />}
                      <strong>{f?.name ?? r}</strong>
                    </div>
                    <span class="sp-muted" style="font-size:11px;text-align:left;">
                      {r === "insurgent" ? "Insurgent · Odd Repair" : "Hegemony · Even Repair"}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          <section class="sp-section" aria-label="Configure Opponent AI">
            <h4>2. Opponent AI ({oppFaction?.name ?? oppRole})</h4>
            <label style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
              <span>Difficulty</span>
              <select
                aria-label="AI Difficulty"
                value={aiDifficulty}
                onChange={(e) => setAiDifficulty((e.currentTarget as HTMLSelectElement).value as UiAiDifficulty)}
              >
                {DIFFICULTY_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {`${opt.label} — ${opt.hint}`}
                  </option>
                ))}
              </select>
            </label>
            <label style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
              <span>AI Doctrine</span>
              <select
                aria-label="AI Doctrine"
                value={aiPersonality}
                onChange={(e) => setAiPersonality((e.currentTarget as HTMLSelectElement).value as UiAiPersonality)}
              >
                {oppPersonalities.map((id) => (
                  <option key={id} value={id}>
                    {PERSONALITY_LABELS[id] ?? id}
                  </option>
                ))}
              </select>
            </label>
          </section>
        </div>

        {/* Options + Live Star System Rules + 19 Variants Roadmap */}
        <div class="sp-setup-cols">
          <section class="sp-section">
            <h4>3. Match Options</h4>
            <label style="display:flex;align-items:center;gap:8px;min-height:36px;cursor:pointer;">
              <input
                type="checkbox"
                checked={tutorialEnabled}
                onChange={(e) => setTutorialEnabled((e.currentTarget as HTMLInputElement).checked)}
              />
              <span>Enable Guided Tutorial Coach (10 step-by-step rules chapters)</span>
            </label>
            <label style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
              <span>Match Seed (optional)</span>
              <input
                type="text"
                placeholder="Auto-generate"
                value={seed}
                aria-label="Match Seed"
                onInput={(e) => setSeed((e.currentTarget as HTMLInputElement).value)}
              />
            </label>
          </section>

          <section class="sp-section">
            <h4>4. Rules &amp; Errata Toggles (Live Star System)</h4>
            <details>
              <summary style="cursor:pointer;font-weight:600;">
                Configure active ruleset options &amp; preview 19 variants
              </summary>
              <div style="display:flex;flex-direction:column;gap:6px;margin-top:8px;">
                <label style="display:flex;align-items:center;gap:8px;font-size:12px;">
                  <input
                    type="checkbox"
                    checked={overrides.keepMobileRevealed === true}
                    onChange={(e) =>
                      setOverrides((prev) => ({
                        ...prev,
                        keepMobileRevealed: (e.currentTarget as HTMLInputElement).checked,
                      }))
                    }
                  />
                  <span>Keep inspected mobile units revealed (VAR-OB-01 preview)</span>
                </label>
                <label style="display:flex;align-items:center;gap:8px;font-size:12px;">
                  <input
                    type="checkbox"
                    checked={overrides.rebellionControlIgnoresPdb === true}
                    onChange={(e) =>
                      setOverrides((prev) => ({
                        ...prev,
                        rebellionControlIgnoresPdb: (e.currentTarget as HTMLInputElement).checked,
                      }))
                    }
                  />
                  <span>Alternate control conversion ignores PDB posture (VAR-OB-02 preview)</span>
                </label>
                <label style="display:flex;align-items:center;gap:8px;font-size:12px;">
                  <input
                    type="checkbox"
                    checked={overrides.possessionCountsVisible === true}
                    onChange={(e) =>
                      setOverrides((prev) => ({
                        ...prev,
                        possessionCountsVisible: (e.currentTarget as HTMLInputElement).checked,
                      }))
                    }
                  />
                  <span>Show opponent possession count integer publicly</span>
                </label>
                <label style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:12px;">
                  <span>Detection Decline Mode</span>
                  <select
                    value={overrides.detectionDeclineMode ?? "mandatory_when_eligible"}
                    onChange={(e) =>
                      setOverrides((prev) => ({
                        ...prev,
                        detectionDeclineMode: (e.currentTarget as HTMLSelectElement).value as NonNullable<StarSystemRulesetOverrides["detectionDeclineMode"]>,
                      }))
                    }
                  >
                    <option value="mandatory_when_eligible">Mandatory (FAQ Default)</option>
                    <option value="optional_decline_clears_on_departure">Optional Decline</option>
                  </select>
                </label>
                {variantCatalog.length > 0 && (
                  <div class="sp-muted" style="font-size:11px;margin-top:6px;">
                    {`Full ${variantCatalog.length}-variant expansion roadmap catalog is viewable in Field Manual → Future Roadmap.`}
                  </div>
                )}
              </div>
            </details>
          </section>
        </div>

        <footer style="display:flex;justify-content:flex-end;gap:8px;">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            class="sp-btn-primary"
            data-role={role}
            disabled={selectedScenario === undefined}
            onClick={() => {
              if (selectedScenario === undefined) return;
              onProceedToBriefing({
                scenarioId: selectedScenario.id,
                role,
                aiDifficulty,
                aiPersonality,
                seed: seed.trim(),
                tutorialEnabled,
                rulesetOverrides: overrides,
              });
            }}
          >
            Review Briefing →
          </button>
        </footer>
      </div>
    </div>
  );
}
