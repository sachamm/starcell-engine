import { Portrait } from "./Artwork.js";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { PublicCatalog } from "../../../core/client.js";
import type { ReferenceTableSection } from "../../../rules/queries/index.js";
import {
  formatBonusDrawFormulaText,
  GLOSSARY_SECTIONS,
} from "../../view-model/rules-glossary.js";
import type { UiVariantMeta } from "../client-factory.js";
import type { ShortcutMap } from "./HelpDialog.js";
import { useModalFocusTrap } from "./useModalFocusTrap.js";

export type CodexTab = "rules" | "missions" | "tables" | "dossiers" | "roadmap" | "shortcuts";

export interface RulesCodexModalProps {
  readonly open: boolean;
  readonly initialTab?: CodexTab;
  readonly catalog: PublicCatalog | null;
  readonly assetMap: Readonly<Record<string, string>>;
  readonly referenceTables: readonly ReferenceTableSection[];
  readonly variantCatalog: readonly UiVariantMeta[];
  readonly shortcutsEnabled: boolean;
  readonly shortcuts: ShortcutMap;
  readonly onToggleShortcutsEnabled: (enabled: boolean) => void;
  readonly onUpdateShortcut: (key: keyof ShortcutMap, value: string) => void;
  readonly onReplayTutorial?: () => void;
  readonly onClose: () => void;
}

export function RulesCodexModal({
  open,
  initialTab = "rules",
  catalog,
  assetMap,
  referenceTables,
  variantCatalog,
  shortcutsEnabled,
  shortcuts,
  onToggleShortcutsEnabled,
  onUpdateShortcut,
  onReplayTutorial,
  onClose,
}: RulesCodexModalProps) {
  const modalRef = useRef<HTMLDivElement | null>(null);
  const [query, setQuery] = useState("");
  const body = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<CodexTab>(initialTab);
  const [dossierFilter, setDossierFilter] = useState<"characters" | "units" | "planets" | "gear">("characters");

  useModalFocusTrap(open, modalRef, onClose, null, null);

  useLayoutEffect(() => {
    if (open) {
      setQuery("");
      setTab(initialTab);
    }
  }, [open, initialTab]);

  useEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [tab, dossierFilter, query]);

  if (!open) {
    return null;
  }

  const terms = query.trim().toLowerCase().split(/\s+/);
  const matches = (...values: unknown[]) => {
    if (!query.trim()) return true;
    const text = values.flat(2).join(" ").toLowerCase();
    return terms.every(term => text.includes(term));
  };
  const searchable = tab !== "shortcuts" && (catalog || (tab !== "missions" && tab !== "dossiers"));
  const matchingRules = tab === "rules"
    ? GLOSSARY_SECTIONS.filter(s => matches(s.title, s.summary, s.bullets))
    : [];
  const matchingMissions = tab === "missions" && catalog !== null
    ? catalog.missions.filter(m => m.availableTiers.includes("star_system") &&
        matches(m.code, m.name, m.description, m.role, m.tacticalHint, formatBonusDrawFormulaText(m.bonusDrawFormula)))
    : [];
  const matchingTables = tab === "tables"
    ? referenceTables.filter(t => matches(t.title, t.subtitle, t.columns, t.notes, t.rows.map(r => r.rowLabel)))
    : [];
  const matchingChars = tab === "dossiers" && dossierFilter === "characters" && catalog !== null
    ? catalog.characters
        .filter((c) => !catalog.scenarioOperativeIds || catalog.scenarioOperativeIds.includes(c.id))
        .filter(c => matches(c.name, c.role, c.title, c.bio, c.tacticalHint))
    : [];
  const matchingUnits = tab === "dossiers" && dossierFilter === "units" && catalog !== null
    ? catalog.units
        .filter((u) => u.availableTiers.includes("star_system"))
        .filter(u => matches(u.name, u.role, u.description, u.mobile ? "Mobile" : "Static", u.tacticalHint))
    : [];
  const matchingPlanets = tab === "dossiers" && dossierFilter === "planets" && catalog !== null
    ? catalog.systems.flatMap((sys) =>
        sys.planets.filter(p => matches(p.name, p.description, p.tacticalHint,
          p.environs.map(env => [env.name, env.description, env.environType, env.tacticalHint]))))
    : [];
  const matchingPossessions = tab === "dossiers" && dossierFilter === "gear" && catalog !== null
    ? catalog.possessions.filter(p => matches(p.name, p.description, p.tacticalHint,
        p.classificationByProfile[catalog.ruleset.corrections.possessionClassification].kind))
    : [];
  const matchingTransports = tab === "dossiers" && dossierFilter === "gear" && catalog !== null
    ? catalog.transports.filter(t => matches("transport", t.name, t.description, t.tacticalHint))
    : [];
  const matchingRoadmap = tab === "roadmap"
    ? variantCatalog.filter(v => matches(v.id, v.summary, v.flag, v.profiles, v.applicableTiers))
    : [];
  const matchCount = tab === "rules" ? matchingRules.length
    : tab === "missions" ? matchingMissions.length
    : tab === "tables" ? matchingTables.length
    : tab === "roadmap" ? matchingRoadmap.length
    : tab === "dossiers"
      ? (dossierFilter === "characters" ? matchingChars.length
        : dossierFilter === "units" ? matchingUnits.length
        : dossierFilter === "planets" ? matchingPlanets.length
        : matchingPossessions.length + matchingTransports.length)
      : 0;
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
        aria-labelledby="sp-codex-title"
        data-testid="rules-codex-modal"
      >
        <header style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <div>
            <div class="sp-role-label">Field Manual &amp; Reference Codex</div>
            <h2 id="sp-codex-title" style="margin:0;font-size:18px;">
              Rules, Mission Cards, Reference Tables &amp; Dossiers
            </h2>
          </div>
          <div class="sp-chip-row">
            {onReplayTutorial !== undefined && (
              <button type="button" onClick={onReplayTutorial}>
                Replay Guided Tutorial
              </button>
            )}
            <button type="button" onClick={onClose}>
              Close
            </button>
          </div>
        </header>

        <div class="sp-tabs" role="tablist" aria-label="Field Manual sections">
          {(
            [
              ["rules", "Core Rules"],
              ["missions", "Missions"],
              ["tables", "Reference Tables"],
              ["dossiers", "Dossiers"],
              ["roadmap", "Future Roadmap"],
              ["shortcuts", "Shortcuts"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              class="sp-tab"
              aria-selected={tab === id}
              tabIndex={tab === id ? 0 : -1}
              onClick={() => { setTab(id); setQuery(""); }}
              onKeyDown={e => {
                const tabs = Array.from(e.currentTarget.parentElement!.querySelectorAll("button"));
                const index = tabs.indexOf(e.currentTarget);
                const next = e.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length
                  : e.key === "ArrowRight" ? (index + 1) % tabs.length
                  : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : null;
                if (next === null) return;
                e.preventDefault();
                tabs[next]?.focus();
                tabs[next]?.click();
              }}
            >
              {label}
            </button>
          ))}
        </div>

        {searchable && (
          <label class="sp-manual-filter">
            <span>Find in this section</span>
            <input type="search" aria-label="Find in this section" placeholder="Search by name or keyword…"
              value={query} onInput={e => setQuery(e.currentTarget.value)} />
            {query.trim() && (
              <span class="sp-manual-count" role="status">{matchCount} {matchCount === 1 ? "result" : "results"}</span>
            )}
          </label>
        )}
        <div ref={body} class="sp-codex-body">
          {searchable && query.trim() && matchCount === 0 && (
            <p class="sp-manual-empty" role="status">No matching entries. Try a shorter search or change sections.</p>
          )}
          {tab === "rules" && (
            <div style="display:flex;flex-direction:column;gap:10px;">
              {matchingRules.map((sec) => (
                <section key={sec.id} class="sp-section">
                  <h4>{sec.title}</h4>
                  <p style="margin:0;font-size:13px;">{sec.summary}</p>
                  <ul class="sp-list-clean">
                    {sec.bullets.map((b, i) => (
                      <li key={i} class="sp-muted" style="font-size:12.5px;">
                        {b}
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}

          {(tab === "missions" || tab === "dossiers") && catalog === null && (
            <div class="sp-section">
              <p class="sp-muted" style="margin:0;">
                Start or resume an operation to browse live scenario missions and dossiers.
              </p>
            </div>
          )}

          {tab === "missions" && catalog !== null && (
            <div class="sp-codex-grid">
              {matchingMissions.map((m) => {
                  const iconUrl = m.assetRefs?.icon ? assetMap[m.assetRefs.icon] : undefined;
                  return (
                    <article key={m.id} class="sp-section">
                      <div style="display:flex;align-items:center;gap:8px;">
                        {iconUrl !== undefined && <img src={iconUrl} alt="" aria-hidden="true" width="28" height="28" />}
                        <div>
                          <strong>{`${m.code} — ${m.name}`}</strong>
                          <div class="sp-muted" style="font-size:11px;">
                            {`${m.role === "insurgent" ? "Insurgent" : "Hegemony"} · ${m.minLetters}–${m.maxLetters} letter(s)`}
                          </div>
                        </div>
                      </div>
                      <p class="sp-muted" style="margin:0;font-size:12px;">
                        {m.description ?? "Declarative mission card."}
                      </p>
                      <div style="font-size:11.5px;">
                        <strong>Bonus Draws:</strong> {formatBonusDrawFormulaText(m.bonusDrawFormula)}
                      </div>
                      {m.tacticalHint && (
                        <div class="sp-tooltip-hint" style="font-size:11.5px;">
                          <strong>Hint:</strong> {m.tacticalHint}
                        </div>
                      )}
                    </article>
                  );
                })}
            </div>
          )}

          {tab === "tables" && (
            <div style="display:flex;flex-direction:column;gap:14px;">
              {matchingTables.map((tbl) => (
                <section key={tbl.id} class="sp-section">
                  <h4>{tbl.title}</h4>
                  <p class="sp-muted" style="margin:0;font-size:12px;">{tbl.subtitle}</p>
                  <div class="sp-table-wrap">
                    <table class="sp-table">
                      <thead>
                        <tr>
                          <th scope="col">Row</th>
                          {tbl.columns.map((c) => (
                            <th key={c} scope="col">{c}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {tbl.rows.map((r, i) => (
                          <tr key={`${tbl.id}_${i}`}>
                            <th scope="row">{r.rowLabel}</th>
                            {r.cells.map((cell, ci) => (
                              <td key={ci} style="font-family:var(--sp-font-mono);font-size:11.5px;">
                                {cell}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <ul class="sp-list-clean">
                    {tbl.notes.map((n, ni) => (
                      <li key={ni} class="sp-muted" style="font-size:11.5px;">{n}</li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}

          {tab === "dossiers" && catalog !== null && (
            <div style="display:flex;flex-direction:column;gap:10px;">
              <div class="sp-chip-row">
                {(["characters", "units", "planets", "gear"] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    aria-pressed={dossierFilter === k}
                    class={dossierFilter === k ? "sp-btn-active" : ""}
                    onClick={() => setDossierFilter(k)}
                  >
                    {k === "characters" ? "Operatives" : k === "units" ? "Military Units" : k === "planets" ? "Planets & Environs" : "Gear & Transports"}
                  </button>
                ))}
              </div>

              {dossierFilter === "characters" && (
                <div class="sp-codex-grid">
                  {matchingChars.map((c) => {
                      const portrait = c.assetRefs?.portrait ? assetMap[c.assetRefs.portrait] : undefined;
                      return (
                        <article key={c.id} class="sp-section">
                          <div style="display:flex;gap:10px;align-items:center;">
                            {portrait !== undefined && <Portrait src={portrait} size={66} alt={c.name} />}
                            <div>
                              <strong>{c.name}</strong>
                              <div class="sp-muted" style="font-size:11px;">{c.title ?? c.role}</div>
                            </div>
                          </div>
                          <div class="sp-stat-mini-grid">
                            <span>CMB {c.combat}</span><span>END {c.endurance}</span>
                            <span>INT {c.intelligence}</span><span>LDR {c.leadership}</span>
                            <span>DIP {c.diplomacy}</span><span>NAV {c.navigation}</span>
                          </div>
                          {c.bio && <p class="sp-muted" style="margin:0;font-size:12px;">{c.bio}</p>}
                          {c.tacticalHint && <div class="sp-tooltip-hint" style="font-size:11.5px;"><strong>Hint:</strong> {c.tacticalHint}</div>}
                        </article>
                      );
                    })}
                </div>
              )}

              {dossierFilter === "units" && (
                <div class="sp-codex-grid">
                  {matchingUnits.map((u) => {
                      const icon = u.assetRefs?.counterIcon ? assetMap[u.assetRefs.counterIcon] : undefined;
                      return (
                        <article key={u.id} class="sp-section">
                          <div style="display:flex;align-items:center;gap:8px;">
                            {icon !== undefined && <img src={icon} alt="" aria-hidden="true" width="32" height="32" />}
                            <div>
                              <strong>{u.name}</strong>
                              <div class="sp-muted" style="font-size:11px;">{`${u.role} · ${u.environCombat} SP · ${u.mobile ? "Mobile" : "Static"}`}</div>
                            </div>
                          </div>
                          {u.description && <p class="sp-muted" style="margin:0;font-size:12px;">{u.description}</p>}
                          {u.tacticalHint && <div class="sp-tooltip-hint" style="font-size:11.5px;"><strong>Hint:</strong> {u.tacticalHint}</div>}
                        </article>
                      );
                    })}
                </div>
              )}

              {dossierFilter === "planets" && (
                <div style="display:flex;flex-direction:column;gap:10px;">
                  {matchingPlanets.map((p) => {
                      const backdrop = p.assetRefs?.backdrop ? assetMap[p.assetRefs.backdrop] : undefined;
                      return (
                        <article key={p.id} class="sp-section">
                          {backdrop !== undefined && <img src={backdrop} alt="" aria-hidden="true" class="sp-planet-backdrop" />}
                          <strong>{p.name}</strong>
                          {p.description && <p class="sp-muted" style="margin:0;font-size:12px;">{p.description}</p>}
                          {p.tacticalHint && <div class="sp-tooltip-hint" style="font-size:11.5px;"><strong>Hint:</strong> {p.tacticalHint}</div>}
                          <div class="sp-codex-grid">
                            {p.environs.map((env) => (
                              <div key={env.id} class="sp-lane-box">
                                <strong>{`${env.name} (${env.actionSection.toUpperCase()} · Size ${env.size})`}</strong>
                                {env.description && <span class="sp-muted" style="font-size:11.5px;">{env.description}</span>}
                                {env.tacticalHint && <span style="font-size:11px;">{env.tacticalHint}</span>}
                              </div>
                            ))}
                          </div>
                        </article>
                      );
                    })}
                </div>
              )}

              {dossierFilter === "gear" && (
                <div class="sp-codex-grid">
                  {matchingPossessions.map((pos) => {
                    const icon = pos.assetRefs?.icon ? assetMap[pos.assetRefs.icon] : undefined;
                    return (
                      <article key={pos.id} class="sp-section">
                        <div style="display:flex;align-items:center;gap:8px;">
                          {icon !== undefined && <img src={icon} alt="" aria-hidden="true" width="24" height="24" />}
                          <div>
                            <strong>{pos.name}</strong>
                            <div class="sp-muted" style="font-size:11px;">{pos.classificationByProfile[catalog.ruleset.corrections.possessionClassification].kind.toUpperCase()}</div>
                          </div>
                        </div>
                        {pos.description && <p class="sp-muted" style="margin:0;font-size:12px;">{pos.description}</p>}
                        {pos.tacticalHint && <div class="sp-tooltip-hint" style="font-size:11.5px;"><strong>Hint:</strong> {pos.tacticalHint}</div>}
                      </article>
                    );
                  })}
                  {matchingTransports.map((t) => {
                    const icon = t.assetRefs?.icon ? assetMap[t.assetRefs.icon] : undefined;
                    return (
                      <article key={t.id} class="sp-section">
                        <div style="display:flex;align-items:center;gap:8px;">
                          {icon !== undefined && <img src={icon} alt="" aria-hidden="true" width="24" height="24" />}
                          <div>
                            <strong>{t.name}</strong>
                            <div class="sp-muted" style="font-size:11px;">{`Transport · M${t.maneuver} / P${t.passengers}`}</div>
                          </div>
                        </div>
                        {t.description && <p class="sp-muted" style="margin:0;font-size:12px;">{t.description}</p>}
                        {t.tacticalHint && <div class="sp-tooltip-hint" style="font-size:11.5px;"><strong>Hint:</strong> {t.tacticalHint}</div>}
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {tab === "roadmap" && (
            <div style="display:flex;flex-direction:column;gap:12px;">
              <section class="sp-section sp-manual-roadmap">
                <h4>Expansion Architecture — Already Built Into the Engine</h4>
                <p class="sp-muted" style="margin:0;font-size:12.5px;">
                  The Star System Edition runs on the exact same clean-room simulation kernel as Tier 2 Province
                  and Tier 3 Galactic campaigns. Below are all {variantCatalog.length} typed rules variants queued
                  for interactive campaign play.
                </p>
              </section>
              <div class="sp-codex-grid">
                {matchingRoadmap.map((v) => (
                  <article key={v.id} class="sp-section">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                      <strong>{v.id}</strong>
                      <span class="sp-pill">{v.profiles.join(", ").replaceAll("_", " ")}</span>
                    </div>
                    <div class="sp-muted" style="font-size:11px;font-family:var(--sp-font-mono);">{v.flag}</div>
                    <p style="margin:0;font-size:12px;">{v.summary}</p>
                    <div class="sp-chip-row">
                      <span class="sp-pill">{`Tiers: ${v.applicableTiers.join(", ")}`}</span>
                      {v.supersededBy.length > 0 && (
                        <span class="sp-pill">{`Superseded by ${v.supersededBy.join(", ")}`}</span>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            </div>
          )}

          {tab === "shortcuts" && (
            <section class="sp-section">
              <h4>Keyboard Shortcuts</h4>
              <label style="display:flex;align-items:center;gap:8px;min-height:36px;cursor:pointer;">
                <input
                  type="checkbox"
                  checked={shortcutsEnabled}
                  onChange={(e) => onToggleShortcutsEnabled((e.currentTarget as HTMLInputElement).checked)}
                />
                <span>Enable single-key shortcuts</span>
              </label>
              {(
                [
                  ["toggleView", "Toggle Map / List View"],
                  ["openDecision", "Open Decision Drawer"],
                  ["undo", "Undo Last Reversible Step"],
                  ["skipPlayback", "Skip Remaining Playback Beats"],
                  ["openHelp", "Open Help & Shortcuts"],
                ] as const
              ).map(([id, label]) => (
                <label
                  key={id}
                  style="display:flex;justify-content:space-between;align-items:center;gap:8px;"
                >
                  <span>{label}</span>
                  <input
                    type="text"
                    onFocus={e => e.currentTarget.select()}
                    maxLength={1}
                    style="width:52px;text-align:center;"
                    aria-label={`${label} codex key`}
                    value={shortcuts[id]}
                    onInput={(e) => {
                      const val = (e.currentTarget as HTMLInputElement).value.trim().slice(0, 1);
                      if (val.length === 1) {
                        onUpdateShortcut(id, val.toLowerCase());
                      }
                    }}
                  />
                </label>
              ))}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
