import { useMemo, useState } from "preact/hooks";
import { buildFieldLog, eventTopics, type HistoryEntry } from "../../view-model/field-log.js";
import type { RightPanelProps } from "./RightPanel.js";

export type AnnouncementVerbosity = "minimal" | "standard" | "verbose";

type Props = Pick<RightPanelProps, "catalog" | "observed" | "playbackLog" | "seededEvents" | "onLocate"> & {
  readonly announcementVerbosity?: AnnouncementVerbosity;
};

export function FieldLog({
  catalog,
  observed,
  playbackLog,
  seededEvents,
  onLocate,
  announcementVerbosity = "standard",
}: Props) {
  const entries = useMemo(() => buildFieldLog(observed, catalog, seededEvents, playbackLog),
    [catalog, observed, seededEvents, playbackLog]);
  const [query, setQuery] = useState("");
  const [topic, setTopic] = useState("");
  const [turn, setTurn] = useState("");
  const [newest, setNewest] = useState(true);
  const words = query.trim().toLowerCase().split(/\s+/);
  const byTurn = new Map<number, HistoryEntry[]>();
  const turns = new Set<number>();
  let count = 0;

  for (const event of entries) {
    turns.add(event.turn);
    if (topic && event.topic !== topic || turn && String(event.turn) !== turn) continue;
    const text = [event.topic, event.actor, event.summary, event.note, event.location?.name,
      event.location?.planetName, `#${event.seq}`].join(" ").toLowerCase();
    if (!words.every((word) => text.includes(word))) continue;
    const group = byTurn.get(event.turn) ?? [];
    group.push(event);
    byTurn.set(event.turn, group);
    count++;
  }
  const groups = [...byTurn.entries()];
  if (newest) {
    groups.reverse();
    for (const [, group] of groups) group.reverse();
  }

  return (
    <section class="sp-section sp-history" aria-label="Causal Event Log">
      <header class="sp-record-tools">
        <h2>
          Event log{" "}
          <small
            aria-live={announcementVerbosity === "minimal" ? "off" : "polite"}
            aria-atomic={announcementVerbosity === "verbose" ? "true" : undefined}
          >
            {count === entries.length ? count : `${count} of ${entries.length}`}
          </small>
        </h2>
        {entries.length > 0 && (
          <>
            <input type="search" aria-label="Search event log" placeholder="Find an event, place or name"
              value={query} onInput={(event) => setQuery(event.currentTarget.value)} />
            <div class="sp-history-options">
              <select aria-label="Filter by turn" value={turn} onChange={(event) => setTurn(event.currentTarget.value)}>
                <option value="">All turns</option>
                {[...turns].reverse().map((n) => <option key={n} value={String(n)}>Turn {n}</option>)}
              </select>
              <select aria-label="Filter by topic" value={topic} onChange={(event) => setTopic(event.currentTarget.value)}>
                <option value="">All topics</option>
                {eventTopics.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
              <button type="button" class="sp-btn-xs" onClick={() => setNewest(!newest)}
                aria-label={newest ? "Show oldest events first" : "Show newest events first"}>
                {newest ? "Latest ↓" : "First ↓"}
              </button>
            </div>
            {(query || topic || turn) && (
              <button type="button" class="sp-record-reset" onClick={() => {
                setQuery("");
                setTurn("");
                setTopic("");
              }}>Clear filters</button>
            )}
          </>
        )}
      </header>
      <div data-testid="causal-event-log">
        {groups.map(([number, group]) => (
          <section key={number} class="sp-history-turn" aria-label={`Turn ${number}`}>
            <h3>Turn {number}<small>{group.length} {group.length === 1 ? "event" : "events"}</small></h3>
            <ol class="sp-log-list">
              {group.map(({ seq, topic, actor, summary, note, location, cause }) => (
                <li key={seq} class="sp-log-entry">
                  <div class="sp-history-label">
                    <span>#{seq} · {topic}</span>
                    {actor && <span data-side={actor}>{actor === "insurgent" ? "Insurgent" : "Hegemony"}</span>}
                  </div>
                  <strong>{summary}</strong>
                  {note && <p class="sp-muted">{note}</p>}
                  {cause && <p class="sp-breadcrumb">{cause}</p>}
                  {location && (
                    <button class="sp-inspect-link" type="button"
                      aria-label={`Inspect ${location.name} on ${location.planetName}`}
                      onClick={() => onLocate(location.planetId, location.environId)}>
                      {location.name} →
                    </button>
                  )}
                </li>
              ))}
            </ol>
          </section>
        ))}
        {!count && (
          <p class="sp-record-empty">{entries.length
            ? "No events match these filters."
            : "No events yet. Resolved actions will appear here."}</p>
        )}
      </div>
    </section>
  );
}
