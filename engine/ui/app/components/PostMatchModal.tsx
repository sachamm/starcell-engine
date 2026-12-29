import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { EventLogEntry, ObservedState, PublicCatalog, Role } from "../../../core/client.js";
import type { TerminalOutcomeViewModel } from "../../view-model/live-decision.js";
import { resolveBeatDisplaySummary, type PlaybackLogEntry } from "../../view-model/playback.js";
import { useModalFocusTrap } from "./useModalFocusTrap.js";

export interface PostMatchModalProps {
  readonly open: boolean;
  readonly outcome: TerminalOutcomeViewModel;
  readonly observed: ObservedState;
  readonly catalog: PublicCatalog;
  readonly assetMap: Readonly<Record<string, string>>;
  readonly seededEvents: readonly EventLogEntry[];
  readonly playbackLog: readonly PlaybackLogEntry[];
  readonly hasNextScenario: boolean;
  readonly onPlayAgain: () => void;
  readonly onNextScenario: () => void;
  readonly onSwitchFaction: () => void;
  readonly onMainMenu: () => void;
  readonly onClose: () => void;
  readonly tutorialActive: boolean;
  readonly onReviewTutorial: () => void;
}

interface ReplayTimelineItem {
  readonly seq: number;
  readonly label: string;
  readonly kind: string;
}

export function PostMatchModal({
  open,
  outcome,
  observed,
  catalog,
  assetMap,
  seededEvents,
  playbackLog,
  hasNextScenario,
  onPlayAgain,
  onNextScenario,
  onSwitchFaction,
  onMainMenu,
  onClose,
  tutorialActive,
  onReviewTutorial,
}: PostMatchModalProps) {
  const modalRef = useRef<HTMLDivElement | null>(null);
  const [cursor, setCursor] = useState<number>(0);
  const [keyEventsOnly, setKeyEventsOnly] = useState(false);
  const [playing, setPlaying] = useState<boolean>(false);

  useModalFocusTrap(open, modalRef, onClose, null, null);

  const allEvents = useMemo<readonly ReplayTimelineItem[]>(() => {
    const items: ReplayTimelineItem[] = [];
    const seen = new Set<number>();
    for (const ev of seededEvents) {
      if (seen.has(ev.seq)) continue;
      seen.add(ev.seq);
      items.push({
        seq: ev.seq,
        kind: ev.kind,
        label: resolveBeatDisplaySummary(ev.kind, ev.summary, ev.data, catalog),
      });
    }
    for (const entry of playbackLog) {
      if (seen.has(entry.seq)) continue;
      seen.add(entry.seq);
      items.push({
        seq: entry.seq,
        kind: entry.kind,
        label: resolveBeatDisplaySummary(entry.kind, entry.summary, entry.detail, catalog),
      });
    }
    return items.sort((a, b) => a.seq - b.seq);
  }, [seededEvents, playbackLog, catalog]);

  const timeline = keyEventsOnly
    ? allEvents.filter(e => /combat|search|control|loyalty|rebellion|victory|eliminat|capture|concede/.test(e.kind))
    : allEvents;

  useEffect(() => {
    if (open) {
      setCursor(Math.max(0, timeline.length - 1));
      setPlaying(false);
    }
  }, [open, timeline.length, keyEventsOnly]);

  useEffect(() => {
    if (!open || !playing || timeline.length === 0) return;
    if (cursor >= timeline.length - 1) {
      setPlaying(false);
      return;
    }
    const t = window.setTimeout(() => setCursor((c) => Math.min(timeline.length - 1, c + 1)), 420);
    return () => window.clearTimeout(t);
  }, [open, playing, cursor, timeline.length]);

  if (!open) {
    return null;
  }

  const playerWon = outcome.winner === observed.viewerRole;
  const winnerRole: Role = outcome.winner === "insurgent" ? "insurgent" : "hegemony";
  const winnerFaction = catalog.factions.find((f) => f.role === winnerRole);
  const winnerCrest = winnerFaction?.assetRefs?.crest ? assetMap[winnerFaction.assetRefs.crest] : undefined;

  const combatCount = allEvents.filter((e) => e.kind.includes("combat")).length;
  const searchCount = allEvents.filter((e) => e.kind.includes("search")).length;
  const politicalChanges = allEvents.filter(e =>
    e.kind === "planet.loyalty_shifted" || e.kind === "planet.loyalty_set" || e.kind === "rebellion.started",
  ).length;
  const currentEntry = timeline[cursor] ?? null;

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
        aria-labelledby="sp-debrief-title"
        data-testid="post-match-modal"
      >
        <header class={`sp-debrief-banner ${playerWon ? "sp-debrief-win" : "sp-debrief-loss"}`}>
          <div style="display:flex;align-items:center;gap:14px;">
            {winnerCrest !== undefined && <img src={winnerCrest} alt="" aria-hidden="true" width="52" height="52" />}
            <div>
              <div class="sp-role-label">{playerWon ? "Operation Successful" : "Operation Concluded"}</div>
              <h2 id="sp-debrief-title" style="margin:0;font-size:22px;">
                {outcome.headline}
              </h2>
              <div class="sp-muted" style="font-size:13px;">{outcome.reason}</div>
            </div>
          </div>
          <button type="button" onClick={onClose}>
            Inspect Final Board
          </button>
        </header>

        {tutorialActive && (
          <button type="button" class="sp-btn-primary" onClick={onReviewTutorial}>
            Review and finish tutorial
          </button>
        )}
        <div class="sp-debrief-metrics">
          <div class="sp-section">
            <span class="sp-role-label">Final Insurgent VP</span>
            <strong style="font-size:20px;font-family:var(--sp-font-mono);">
              {`${outcome.finalVp} / ${outcome.vpThreshold}`}
            </strong>
          </div>
          <div class="sp-section">
            <span class="sp-role-label">Turns Played</span>
            <strong style="font-size:20px;font-family:var(--sp-font-mono);">{observed.turn}</strong>
          </div>
          <div class="sp-section">
            <span class="sp-role-label">Combats</span>
            <strong style="font-size:20px;font-family:var(--sp-font-mono);">{combatCount}</strong>
          </div>
          <div class="sp-section">
            <span class="sp-role-label">Searches</span>
            <strong style="font-size:20px;font-family:var(--sp-font-mono);">{searchCount}</strong>
          </div>
          <div class="sp-section">
            <span class="sp-role-label">Loyalty changes &amp; uprisings</span>
            <strong style="font-size:20px;font-family:var(--sp-font-mono);">{politicalChanges}</strong>
          </div>
        </div>

        <section class="sp-section" aria-label="Role-filtered Replay Scrubber">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <h4>Operation replay</h4>
            <button type="button" aria-pressed={keyEventsOnly} onClick={() => setKeyEventsOnly(value => !value)}>
              {keyEventsOnly ? "Show all events" : "Key events only"}
            </button>
          </div>
          {timeline.length > 0 ? (
            <>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <button
                  type="button"
                  class="sp-btn-xs"
                  disabled={cursor <= 0}
                  onClick={() => {
                    setPlaying(false);
                    setCursor((c) => Math.max(0, c - 1));
                  }}
                >
                  Prev
                </button>
                <button
                  type="button"
                  class="sp-btn-xs"
                  onClick={() => {
                    if (cursor >= timeline.length - 1) setCursor(0);
                    setPlaying((p) => !p);
                  }}
                >
                  {playing ? "Pause" : "Play"}
                </button>
                <button
                  type="button"
                  class="sp-btn-xs"
                  disabled={cursor >= timeline.length - 1}
                  onClick={() => {
                    setPlaying(false);
                    setCursor((c) => Math.min(timeline.length - 1, c + 1));
                  }}
                >
                  Next
                </button>
                <input
                  type="range"
                  min={0}
                  max={Math.max(0, timeline.length - 1)}
                  value={cursor}
                  aria-label="Replay timeline cursor"
                  style="flex:1 1 180px;"
                  onInput={(e) => {
                    setPlaying(false);
                    setCursor(Number.parseInt((e.currentTarget as HTMLInputElement).value, 10));
                  }}
                />
                <span class="sp-muted" style="font-family:var(--sp-font-mono);font-size:12px;">
                  {`${cursor + 1}/${timeline.length}`}
                </span>
              </div>
              {currentEntry !== null && (
                <div class="sp-lane-box" data-testid="replay-scrubber-entry">
                  <strong>{`#${currentEntry.seq} ${currentEntry.label}`}</strong>
                </div>
              )}
            </>
          ) : (
            <div class="sp-muted">{keyEventsOnly ? "No key events in this replay." : "No recorded events in this session."}</div>
          )}
        </section>

        <footer style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;">
          <button type="button" onClick={onMainMenu}>
            Main Menu
          </button>
          <button type="button" onClick={onSwitchFaction}>
            Switch Faction
          </button>
          {hasNextScenario && (
            <button type="button" onClick={onNextScenario}>
              Next Scenario
            </button>
          )}
          <button type="button" class="sp-btn-primary" data-role={observed.viewerRole} onClick={onPlayAgain}>
            Play Again
          </button>
        </footer>
      </div>
    </div>
  );
}
