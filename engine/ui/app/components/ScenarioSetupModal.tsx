import { ScenarioArt } from "./Artwork.js";
import { useEffect, useRef, useState } from "preact/hooks";
import type { CampaignManifest, FactionsDef } from "../../../core/campaign.js";
import type { HqMode, RulesetConfig, VariantProfile } from "../../../core/config.js";
import type { PublicScenarioSummary } from "../../../core/catalog.js";
import type { Role } from "../../../core/client.js";
import type {
  StarSystemRulesetOverrides,
  UiAiDifficulty,
  UiAiPersonality,
  UiVariantMeta,
} from "../client-factory.js";
import { useModalFocusTrap } from "./useModalFocusTrap.js";

export interface SetupOverrides extends StarSystemRulesetOverrides {
  readonly variantProfile?: VariantProfile;
  readonly clarificationProfile?: RulesetConfig["corrections"]["clarificationProfile"];
  readonly hqMode?: HqMode;
  readonly allowStationaryOrbitalInterception?: boolean;
  readonly variantFlags?: Partial<RulesetConfig["variantFlags"]>;
}

export interface ScenarioSetupConfig {
  readonly scenarioId: string;
  readonly role: Role;
  readonly aiDifficulty: UiAiDifficulty;
  readonly aiPersonality: UiAiPersonality;
  readonly seed: string;
  readonly tutorialEnabled: boolean;
  readonly rulesetOverrides: SetupOverrides;
}

export interface ScenarioSetupModalProps {
  readonly open: boolean;
  readonly campaign: { readonly manifest: CampaignManifest; readonly factions: FactionsDef };
  readonly hasPopulationHomeworlds?: boolean;
  readonly scenarios: readonly PublicScenarioSummary[];
  readonly assetMap: Readonly<Record<string, string>>;
  readonly variantCatalog: readonly UiVariantMeta[];
  readonly initialConfig: ScenarioSetupConfig;
  readonly onLaunch: (config: ScenarioSetupConfig) => void;
  readonly onProceedToBriefing: (config: ScenarioSetupConfig) => void;
  readonly onClose: () => void;
}

const TIERS = [
  { id: "star_system", label: "Star System" },
  { id: "province", label: "Province" },
  { id: "galactic", label: "Galactic" },
] as const;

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
  hasPopulationHomeworlds = true,
  scenarios,
  assetMap,
  variantCatalog,
  initialConfig,
  onLaunch,
  onProceedToBriefing,
  onClose,
}: ScenarioSetupModalProps) {
  const modalRef = useRef<HTMLDivElement | null>(null);
  const initialTier = scenarios.find(s => s.id === initialConfig.scenarioId && s.playable)?.tier
    ?? scenarios.find(s => s.playable)?.tier ?? "star_system";
  const [tierTab, setTierTab] = useState<"star_system" | "province" | "galactic">(initialTier);
  const [scenarioId, setScenarioId] = useState<string>(initialConfig.scenarioId);
  const [role, setRole] = useState<Role>(initialConfig.role);
  const [aiDifficulty, setAiDifficulty] = useState<UiAiDifficulty>(initialConfig.aiDifficulty);
  const [aiPersonality, setAiPersonality] = useState<UiAiPersonality>(initialConfig.aiPersonality);
  const [seed, setSeed] = useState<string>(initialConfig.seed);
  const [tutorialEnabled, setTutorialEnabled] = useState<boolean>(initialConfig.tutorialEnabled);
  const [overrides, setOverrides] = useState<SetupOverrides>(initialConfig.rulesetOverrides);

  const wasOpenRef = useRef<boolean>(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setTierTab(initialTier);
      setScenarioId(initialConfig.scenarioId);
      setRole(initialConfig.role);
      setAiDifficulty(initialConfig.aiDifficulty);
      setAiPersonality(initialConfig.aiPersonality);
      setSeed(initialConfig.seed);
      setTutorialEnabled(initialConfig.tutorialEnabled);
      setOverrides(initialConfig.rulesetOverrides);
    }
    wasOpenRef.current = open;
  }, [open, initialConfig, initialTier]);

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
  const selectedScenario = tierScenarios.find(s => s.playable && s.id === scenarioId)
    ?? tierScenarios.find(s => s.playable);
  const province = tierTab === "province";
  const variants = variantCatalog.filter(v => v.applicableTiers.includes("province") && v.id !== "VAR-EO-12");
  const { variantFlags, variantProfile: profile = "standard", clarificationProfile,
    hqMode = selectedScenario?.hqMode ?? "disabled", allowStationaryOrbitalInterception, ...base } = overrides;
  const enabled = (v: UiVariantMeta) => {
    const explicit = variantFlags?.[v.flag as keyof RulesetConfig["variantFlags"]];
    if (typeof explicit === "boolean") return explicit;
    if (v.flag === "alternateControlConversion" && overrides.rebellionControlIgnoresPdb) return true;
    if (v.flag === "persistInspectedMobileVisibility" && overrides.keepMobileRevealed) return true;
    return profile !== "standard" && v.profiles.includes(profile);
  };
  const active = variants.filter(enabled);
  const selected = (id: string) => active.some(v => v.id === id || v.flag === id);
  const errors = province ? active.flatMap(v => [
    ...v.dependencies.filter(d => d === "population_homeworlds" ? !hasPopulationHomeworlds
      : d === "hq_enabled" ? hqMode === "disabled" : d !== "province_domino" && !selected(d))
      .map(d => v.id + " requires " + d.replaceAll("_", " ")),
    ...[...v.conflicts, ...v.supersededBy].filter(selected).map(id => v.id + " conflicts with " + id),
  ]) : [];
  const config = selectedScenario && errors.length === 0 && {
    scenarioId: selectedScenario.id, role, aiDifficulty, aiPersonality,
    seed: seed.trim(), tutorialEnabled: !province && tutorialEnabled,
    rulesetOverrides: province ? {
      ...base, keepMobileRevealed: false, rebellionControlIgnoresPdb: false,
      variantProfile: profile, clarificationProfile: clarificationProfile ?? "standard",
      hqMode, allowStationaryOrbitalInterception: allowStationaryOrbitalInterception ?? false,
      variantFlags: Object.fromEntries(variants.filter(v => variantFlags?.[v.flag as keyof RulesetConfig["variantFlags"]] !== undefined
        || (v.flag === "alternateControlConversion" && base.rebellionControlIgnoresPdb)
        || (v.flag === "persistInspectedMobileVisibility" && base.keepMobileRevealed))
        .map(v => [v.flag, enabled(v)])),
    } : base,
  };

  const provMapPath = scenarios.find(s => s.tier === "province")?.assetRefs?.scenarioMap;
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
        class="sp-modal sp-modal-xl sp-launch-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sp-setup-title"
        data-testid="scenario-setup-modal"
      >
        <header class="sp-launch-heading">
          <div>
            <div class="sp-launch-label">{campaign.manifest.name}</div>
            <h2 id="sp-setup-title">Operation Setup</h2>
          </div>
          <button type="button" onClick={onClose}>Back</button>
        </header>

        <div class="sp-tabs" role="tablist" aria-label="Campaign tiers">
          {TIERS.map(({ id, label }, index) => (
            <button
              key={id}
              id={`sp-tier-${id}`}
              type="button"
              role="tab"
              class="sp-tab"
              aria-controls="sp-tier-scenarios"
              aria-selected={tierTab === id}
              tabIndex={tierTab === id ? 0 : -1}
              onClick={() => setTierTab(id)}
              onKeyDown={(e) => {
                const next = e.key === "ArrowRight" ? (index + 1) % TIERS.length
                  : e.key === "ArrowLeft" ? (index + TIERS.length - 1) % TIERS.length
                  : e.key === "Home" ? 0 : e.key === "End" ? TIERS.length - 1 : undefined;
                if (next === undefined) return;
                e.preventDefault();
                e.currentTarget.parentElement?.querySelectorAll("button")[next]?.focus();
                setTierTab(TIERS[next]!.id);
              }}
            >
              <span>Tier {index + 1}</span> {label} {!scenarios.some(s => s.tier === id && s.playable) && <small>Preview</small>}
            </button>
          ))}
        </div>

        <div class="sp-launch-grid" data-tier={tierTab}>
          <section class="sp-scenario-grid" id="sp-tier-scenarios" role="tabpanel" aria-labelledby={`sp-tier-${tierTab}`}>
            {province && !selectedScenario && provMapUrl !== undefined && (
              <div class="sp-roadmap-banner">
                <img src={provMapUrl} alt="Province tier map preview" class="sp-roadmap-map" />
                <div>
                  <span class="sp-edition-badge">Coming in Expansion</span>
                  <p class="sp-muted" style="margin:6px 0 0 0;font-size:12px;">
                    Preview inter-system travel, orbital interception and regional control.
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
                    Preview taxation, strategic assignments and planetary secrets.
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
                  {scn.playable ? <ScenarioArt tutorial={!!scn.recommendedTutorial} original={art} />
                    : art && <img src={art} alt="" class="sp-scenario-thumb" />}
                  <div class="sp-launch-heading">
                    <h3>{scn.name}</h3>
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
                  <p class="sp-muted">
                    {scn.description ?? scn.briefing?.summary ?? "Scenario configuration ready."}
                  </p>
                  {scn.playable ? (
                    <button
                      type="button"
                      class="sp-launch-select"
                      aria-label={`${isSelected ? "Selected" : "Select Scenario"} · ${scn.name}`}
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

          {selectedScenario && (
            <div class="sp-launch-controls">
              <section aria-label="Choose Faction">
                <h3>Your faction</h3>
                <div class="sp-launch-roles">
                  {(["insurgent", "hegemony"] as const).map((r) => {
                    const f = r === "insurgent" ? insFaction : hegFaction;
                    const crest = f?.assetRefs?.crest ? assetMap[f.assetRefs.crest] : undefined;
                    const active = role === r;
                    return (
                      <button
                        key={r}
                        type="button"
                        class={`sp-faction-pick${active ? " sp-btn-active" : ""}`}
                        data-role={r}
                        aria-pressed={active}
                        onClick={() => {
                          setRole(r);
                          setAiPersonality("balanced");
                        }}
                      >
                        <span class="sp-launch-crest">
                          {crest !== undefined && <img src={crest} alt="" aria-hidden="true" width="24" height="24" />}
                          <strong>{f?.name ?? r}</strong>
                        </span>
                        <span class="sp-muted">
                          {r === "insurgent"
                            ? "Insurgent · Covert ops & uprisings"
                            : "Hegemony · Orbital grid & garrisons"}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>

              <section aria-label="Configure Opponent AI">
                <h3>Opponent AI · {oppFaction?.name ?? oppRole}</h3>
                <label class="sp-launch-field">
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
                <label class="sp-launch-field">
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

              {selectedScenario?.briefing && (
                <section class="sp-setup-brief" aria-label="Selected operation objectives">
                  <h3>Operation objectives</h3>
                  <p class="sp-setup-objective">
                    <strong>Your goal: </strong>
                    {role === "insurgent"
                      ? selectedScenario.briefing.insurgentObjective
                      : selectedScenario.briefing.hegemonyObjective}
                  </p>
                  <p class="sp-muted" style="margin:4px 0 0;font-size:12px;">
                    <strong>Opponent: </strong>
                    {role === "insurgent"
                      ? selectedScenario.briefing.hegemonyObjective
                      : selectedScenario.briefing.insurgentObjective}
                  </p>
                </section>
              )}

              <section>
                <h3>Match options</h3>
                <label>
                  <input
                    type="checkbox"
                    disabled={province} checked={!province && tutorialEnabled}
                    onChange={(e) => setTutorialEnabled((e.currentTarget as HTMLInputElement).checked)}
                  />
                  <span>Enable Guided Tutorial Coach</span>
                </label>
                <label class="sp-launch-field">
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

              <details>
                <summary>Rules &amp; variants</summary>
                <div style="display:flex;flex-direction:column;gap:6px;margin-top:8px;">
                  {province ? <>
                    <label>Variant profile
                      <select value={profile} onChange={e => setOverrides({ ...overrides,
                        variantProfile: e.currentTarget.value as VariantProfile, variantFlags: {},
                        rebellionControlIgnoresPdb: false, keepMobileRevealed: false })}>
                        <option value="standard">Standard</option>
                        <option value="optional_balance">Optional balance</option>
                        <option value="extended_overhaul">Extended overhaul</option>
                      </select>
                    </label>
                    <label>Clarification profile
                      <select value={clarificationProfile ?? "standard"} onChange={e => setOverrides({
                        ...overrides, clarificationProfile: e.currentTarget.value === "standard" ? "standard" : "strict_baseline" })}>
                        <option value="standard">Standard</option>
                        <option value="strict_baseline">Strict baseline</option>
                      </select>
                    </label>
                    <label>HQ mode
                      <select value={hqMode} onChange={e => setOverrides({ ...overrides, hqMode: e.currentTarget.value as HqMode })}>
                        <option value="disabled">Disabled</option>
                        <option value="fixed_baseline">Fixed</option>
                        <option value="relocatable_extension">Relocatable</option>
                      </select>
                    </label>
                    <label><input type="checkbox" checked={allowStationaryOrbitalInterception ?? false}
                      onChange={e => setOverrides({ ...overrides, allowStationaryOrbitalInterception: e.currentTarget.checked })} />
                      Allow stationary orbital interception
                    </label>
                    {variants.map(v => <label key={v.id}>
                      <input type="checkbox" checked={enabled(v)} onChange={e => setOverrides({ ...overrides,
                        variantFlags: { ...variantFlags, [v.flag]: e.currentTarget.checked } })} />
                      {v.id} · {v.flag === "alternateControlConversion"
                        ? "Rebelling planets convert only when Insurgent military alone is present (defense base status ignored)"
                        : v.summary}
                    </label>)}
                    {active.some(v => v.conflicts.includes("standard_bonus_draws")) &&
                      <p>Dice resolution replaces standard bonus draws.</p>}
                    {errors.map(error => <p key={error} role="alert">{error}</p>)}
                  </> : <>
                  <label>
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
                    <span>Keep inspected mobile units revealed after first contact</span>
                  </label>
                  <label>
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
                    <span>Rebelling planets convert only when Insurgent military alone is present (defense base status ignored)</span>
                  </label>
                  </>}
                  <label>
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
                    <span>Show opponent equipment count publicly</span>
                  </label>
                  <label class="sp-launch-field">
                    <span>Orbital Detection Checks</span>
                    <select
                      value={overrides.detectionDeclineMode ?? "mandatory_when_eligible"}
                      onChange={(e) =>
                        setOverrides((prev) => ({
                          ...prev,
                          detectionDeclineMode: (e.currentTarget as HTMLSelectElement).value as NonNullable<StarSystemRulesetOverrides["detectionDeclineMode"]>,
                        }))
                      }
                    >
                      <option value="mandatory_when_eligible">Mandatory when eligible (Standard)</option>
                      <option value="optional_decline_clears_on_departure">Allow defender to decline</option>
                    </select>
                  </label>
                </div>
              </details>
            </div>
          )}
        </div>

        <footer class="sp-launch-footer">
          {selectedScenario ? (
            <>
              <strong aria-live="polite">{selectedScenario?.name}</strong>
              <button type="button" onClick={onClose}>Cancel</button>
              <button type="button" disabled={!config} onClick={() => config && onProceedToBriefing(config)}>
                Review Briefing
              </button>
              <button type="button" class="sp-btn-primary" data-role={role}
                disabled={!config} onClick={() => config && onLaunch(config)}>
                Deploy now →
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => {
                setTierTab("star_system");
                modalRef.current?.querySelector<HTMLElement>("#sp-tier-star_system")?.focus();
              }}
            >
              Return to Star System
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
