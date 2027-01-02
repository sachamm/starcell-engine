import type { PostMatchDisclosurePayload } from "../../../core/session.js";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { EventLogEntry, ObservedState, PublicCatalog, Role } from "../../../core/client.js";
import type { TerminalOutcomeViewModel } from "../../view-model/live-decision.js";
import type { PlaybackLogEntry } from "../../view-model/playback.js";
import { buildReplay, debriefReason, finalPosition, replayActivity, sideName, type ReplayEntry } from "../../view-model/debrief.js";
import "../../styles/debrief.css";
import { Artwork } from "./Artwork.js";
import { useModalFocusTrap } from "./useModalFocusTrap.js";

export interface PostMatchModalProps {
  readonly replayFloorObsSeq?: number;
  readonly replayFloorTurn?: number;
  readonly disclosure?: PostMatchDisclosurePayload | null;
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

function caption(event: ReplayEntry) {
  return [`Turn ${event.turn}`, event.phase, event.side && sideName(event.side)]
    .filter(Boolean).join(" · ");
}

function OperationReplay({ entries, role, floor, total }: { floor: number | null; total: number | undefined; entries: readonly ReplayEntry[]; role: Role }) {
  const [selected, setSelected] = useState<number | null>(null);
  const [highlights, setHighlights] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const log = useRef<HTMLDivElement>(null);
  const activity = useMemo(() => replayActivity(entries), [entries]);
  const timeline = useMemo(() => highlights ? entries.filter(e => e.highlight) : entries, [entries, highlights]);
  const turns = useMemo(() => [...new Set(timeline.map(e => e.turn))], [timeline]);
  const index = selected === null ? timeline.length - 1 : timeline.findIndex(e => e.seq === selected);
  const cursor = index < 0 ? Math.max(0, timeline.length - 1) : index;
  const current = timeline[cursor];
  const last = cursor >= timeline.length - 1;

  function seek(next: number) {
    setPlaying(false);
    setSelected(timeline[Math.max(0, Math.min(next, timeline.length - 1))]?.seq ?? null);
  }

  useEffect(() => {
    if (!playing || !current) return;
    if (last) {
      setPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => setSelected(timeline[cursor + 1]!.seq), 1800 / speed);
    return () => window.clearTimeout(timer);
  }, [playing, current, last, cursor, timeline, speed]);

  useLayoutEffect(() => {
    const list = log.current;
    const row = list?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!list || !row) return;
    const reveal = () => {
      const delta = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
      if (delta < 0 || delta + row.offsetHeight > list.clientHeight) {
        list.scrollTop += delta - Math.max(0, (list.clientHeight - row.offsetHeight) / 2);
      }
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    return () => observer.disconnect();
  }, [current, highlights]);

  function toggleFilter() {
    setPlaying(false);
    if (!highlights && current && !current.highlight) {
      // Stay near the same moment when changing the level of detail.
      const neighbor = timeline.slice(0, cursor).findLast(e => e.highlight) ?? timeline.find(e => e.highlight);
      setSelected(neighbor?.seq ?? null);
    }
    setHighlights(!highlights);
  }

  return (
    <section class="sp-report-replay" aria-label="Role-filtered Replay Scrubber">
      <div class="sp-report-row">
        <div>
          <h3>Operation replay</h3>
          <small>Events visible to the {sideName(role)} side</small>
        </div>
        <button type="button" aria-pressed={highlights} onClick={toggleFilter}>
          {highlights ? "Show all events" : "Key events only"}
        </button>
      </div>
      {floor !== null && <strong>Retained history from Turn {floor}</strong>}
      {activity && <small class="sp-report-activity">{activity}</small>}
      {total !== undefined && <small>{total} total match actions</small>}
      {!current ? (
        <p>{highlights ? "No key events in this replay." : "No recorded events in this session."}</p>
      ) : (
        <>
          <div class="sp-report-controls">
            {turns.length > 1 && (
              <select aria-label="Jump to turn" value={current.turn}
                onChange={e => seek(timeline.findIndex(item => item.turn === Number(e.currentTarget.value)))}>
                {turns.map(turn => <option key={turn} value={turn}>Turn {turn}</option>)}
              </select>
            )}
            <button type="button" disabled={cursor === 0} onClick={() => seek(cursor - 1)}>Prev</button>
            <button type="button" class="sp-report-play" disabled={timeline.length < 2}
              onClick={() => {
                if (last) setSelected(timeline[0]!.seq);
                setPlaying(!playing);
              }}>
              <span aria-hidden="true">{playing ? "Ⅱ" : "▶"}</span>{playing ? "Pause" : "Play"}
            </button>
            <button type="button" disabled={last} onClick={() => seek(cursor + 1)}>Next</button>
            <select aria-label="Replay speed" value={speed} onChange={e => setSpeed(Number(e.currentTarget.value))}>
              {[0.5, 1, 2, 4].map(rate => <option key={rate} value={rate}>{rate}×</option>)}
            </select>
          </div>
          <div class="sp-report-row sp-report-cursor">
            <input type="range" min={0} max={timeline.length - 1} value={cursor}
              aria-label="Replay timeline cursor" aria-valuetext={`${caption(current)}. ${current.label}`}
              onInput={e => seek(Number(e.currentTarget.value))} />
            <span>{cursor + 1} / {timeline.length}</span>
          </div>
          <div ref={log} role="listbox" aria-label="Replay events" class="sp-report-event-list" tabIndex={0}
            aria-activedescendant={`sp-event-${current.seq}`}
            onKeyDown={e => {
              const positions: Record<string, number> = {
                ArrowUp: cursor - 1, ArrowDown: cursor + 1, Home: 0, End: timeline.length - 1,
                PageUp: cursor - 5, PageDown: cursor + 5,
              };
              if (!Object.hasOwn(positions, e.key)) return;
              e.preventDefault();
              e.stopPropagation();
              seek(positions[e.key]!);
            }}>
            {timeline.map((event, i) => (
              <div key={event.seq} id={`sp-event-${event.seq}`} role="option" aria-selected={i === cursor}
                data-testid={i === cursor ? "replay-scrubber-entry" : undefined}
                data-role={event.side ?? "system"} onClick={() => { log.current?.focus({ preventScroll: true }); seek(i); }}>
                <small>{caption(event)}</small>
                <span>{event.label}</span>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

export function PostMatchModal(props: PostMatchModalProps) {
  const { open, outcome, observed, catalog, assetMap, seededEvents, playbackLog } = props;
  const modalRef = useRef<HTMLDivElement | null>(null);
  const illustrated = useContext(Artwork) !== null;
  useModalFocusTrap(open, modalRef, props.onClose, null, null);
  const entries = useMemo(() => buildReplay(seededEvents, playbackLog, observed, catalog, outcome),
    [seededEvents, playbackLog, observed, catalog, outcome.headline]);
  if (!open) return null;

  const disclosure = props.disclosure?.authorized === true ? props.disclosure : null;
  const floor = (props.replayFloorObsSeq ?? 0) > 0 ? props.replayFloorTurn ?? entries[0]?.turn ?? observed.turn : null;
  const winner = catalog.factions.find(f => f.role === outcome.winner);
  const crest = winner?.assetRefs?.crest && assetMap[winner.assetRefs.crest];
  const artRef = catalog.scenarioAssetRefs?.briefingArt;
  const campaignArt = !illustrated && artRef ? assetMap[artRef] : undefined;
  const { factions, planets } = finalPosition(observed, catalog);
  const result = outcome.winner === "draw" ? "Draw" : outcome.winner === observed.viewerRole ? "Victory" : "Defeat";
  const concession = observed.terminalOutcome?.reason === "concession";

  return (
    <div class="sp-modal-backdrop" role="presentation" onClick={e => { if (e.target === e.currentTarget) props.onClose(); }}>
      <div ref={modalRef} class="sp-modal sp-report" role="dialog" aria-modal="true"
        aria-labelledby="sp-debrief-title" aria-describedby="sp-debrief-reason" data-testid="post-match-modal">
        <div class="sp-report-hero" data-result={result} data-art={campaignArt ? "campaign" : "illustrated"}
          style={campaignArt ? { "--report-art": `url("${campaignArt}")` } : undefined}>
          {crest && <img src={crest} alt="" width="66" height="66" />}
          <div>
            <div class="sp-report-kicker">{catalog.scenarioName} · Turn {observed.turn} of {catalog.turnLimit}</div>
            <h2 id="sp-debrief-title">{result}
              {winner && <span> · {winner.name} wins</span>}
            </h2>
            <p id="sp-debrief-reason">{debriefReason(outcome, observed, catalog)}</p>
          </div>
          <button type="button" onClick={props.onClose}>Inspect Final Board</button>
        </div>
        <div class="sp-report-body">
          <section class="sp-report-position" aria-label="After-action report">
            <h3>Final position</h3>
            {!concession && (
              <div class="sp-report-score">
                <strong>{outcome.finalVp}</strong>
                <span>Insurgent VP</span>
                <small>Turn-limit target · {outcome.vpThreshold} VP</small>
              </div>
            )}
            <table aria-label="Final totals by faction">
              <thead>
                <tr><th scope="col">Faction</th><th scope="col">Planets held</th><th scope="col">Killed</th><th scope="col">Captive</th></tr>
              </thead>
              <tbody>
                {factions.map(f => (
                  <tr key={f.role}>
                    <th scope="row" data-role={f.role}>{sideName(f.role)}{observed.viewerRole === f.role && <small> · You</small>}</th>
                    <td>{f.held}</td><td>{f.killed}</td><td>{f.captured}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <small>Casualty counts refer to each side’s own operatives.</small>
            {factions.filter(f => f.intel).map(f => <div key={f.role} class="sp-report-intel">{sideName(f.role)} intelligence objective secured</div>)}
            {disclosure && <>
              <h4>Headquarters disclosure</h4>
              <p>{disclosure.secretBaseLocationId ?? (disclosure.secretBaseRevealed ? "Revealed" : "Undisclosed")}</p>
              {disclosure.provinceDisclosure?.hqHistory.map(fact =>
                <p key={fact.id}>Turn {fact.turn} · {fact.text}</p>)}
            </>}
            {planets.length > 0 && (
              <div class="sp-report-worlds">
                <h4>Planetary control</h4>
                {planets.map((p, index) => (
                  <div key={index} class="sp-report-row">
                    <div><strong>{p.name}</strong><small>{p.status}</small></div>
                    <span data-role={p.controller}>{p.controller === "neither" ? "Contested" : sideName(p.controller)}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
          <OperationReplay floor={floor} total={disclosure?.totalAuthoritativeActions} entries={entries} role={observed.viewerRole} />
        </div>
        <footer class="sp-report-footer">
          <button type="button" onClick={props.onMainMenu}>Main Menu</button>
          {props.tutorialActive && <button type="button" class="sp-report-tutorial" onClick={props.onReviewTutorial}>Review and finish tutorial</button>}
          <button type="button" onClick={props.onSwitchFaction}>Switch Faction</button>
          {props.hasNextScenario && <button type="button" onClick={props.onNextScenario}>Next Scenario</button>}
          <button type="button" class="sp-btn-primary" data-role={observed.viewerRole} onClick={props.onPlayAgain}>Play Again</button>
        </footer>
      </div>
    </div>
  );
}
