import type { EventLogEntry, ObservedState, PublicCatalog, Role } from "../../core/client.js";
import { DECISION_COPY } from "./decision-presentation.js";
import { resolveBeatDisplaySummary, type PlaybackLogEntry } from "./playback.js";

export const eventTopics = ["Movement", "Combat", "Missions", "Politics", "Personnel", "Other"] as const;
type EventTopic = typeof eventTopics[number];

export interface HistoryEntry {
  readonly seq: number;
  readonly kind: string;
  readonly phase: string | null;
  readonly turn: number;
  readonly topic: EventTopic;
  readonly actor: Role | null;
  readonly summary: string;
  readonly note: string;
  readonly cause: string | null;
  readonly location: { planetId: string; environId: string; name: string; planetName: string } | null;
}

function topicFor(kind: string): EventTopic {
  if (/combat|search|fire|loss_allocation|unit\.eliminated/.test(kind)) return "Combat";
  if (/mission|camp|item\.|possession|roll_table/.test(kind)) return "Missions";
  if (/planet|control|rebellion|pdb|intel_objective|game\./.test(kind)) return "Politics";
  if (/move|detect|reaction|reinforcement|transport|setup/.test(kind)) return "Movement";
  if (/operative|heal|prisoner|custody/.test(kind)) return "Personnel";
  return "Other";
}

function decisionTitle(key: string): string | undefined {
  return Object.hasOwn(DECISION_COPY, key) ? DECISION_COPY[key as keyof typeof DECISION_COPY].title : undefined;
}

/** Materialize only role-local events already revealed by playback. A live beat
 * lacks a turn field, but each new turn has a public turn.advanced boundary.
 * Snapshots contain the turn directly and can overlap an already applied beat. */
export function buildFieldLog(
  observed: ObservedState,
  catalog: PublicCatalog,
  seeded: readonly EventLogEntry[],
  played: readonly PlaybackLogEntry[],
): readonly HistoryEntry[] {
  const bySeq = new Map<number, EventLogEntry | PlaybackLogEntry>();
  for (const event of seeded) bySeq.set(event.seq, event);
  for (const beat of played) if (!bySeq.has(beat.seq)) bySeq.set(beat.seq, beat);
  const events = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const planets = catalog.systems.flatMap((system) => system.planets);
  const locations = new Map(planets.flatMap((planet) => planet.environs.map((env) =>
    [env.id, { planetId: planet.id, environId: env.id, name: env.name, planetName: planet.name }] as const)));
  const visible = new Set((observed.planets ?? []).flatMap((p) => p.environs.map((env) => env.id)));
  const characters = new Map(catalog.characters.map((op) => [op.id, op.name]));
  const ships = new Map(catalog.transports.map((ship) => [ship.id, ship.name]));
  const gear = new Map(catalog.possessions.map((item) => [item.id, item.name]));
  const summaries = new Map<number, string>();
  const firstAdvance = played.find((beat) => beat.kind === "turn.advanced")?.detail["turn"];
  let turn = typeof firstAdvance === "number" ? Math.max(1, firstAdvance - 1) : observed.turn;
  return events.map((event) => {
    const { kind, seq, actorRole: actor, causalParentSeq: parent } = event;
    const data = "data" in event ? event.data : event.detail;
    if ("turn" in event) turn = event.turn;
    else if (kind === "turn.advanced" && typeof data["turn"] === "number") turn = data["turn"];

    const id = (key: string) => typeof data[key] === "string" ? data[key] : "";
    const destination = locations.get(id("destinationEnvironId") || id("environId") || id("targetEnvironId"));
    const location = destination && visible.has(destination.environId) ? destination : null;
    const ship = ships.get(id("transportId"));
    const owner = characters.get(id("ownerOperativeId"));
    const item = gear.get(id("possessionId"));
    const notes: string[] = [];
    let summary = resolveBeatDisplaySummary(kind, event.summary, data, catalog);
    if (kind.startsWith("action.")) {
      summary = decisionTitle(kind.slice(7)) ?? "Order confirmed";
    } else if (kind === "resolution.outcome" && id("nextKind")) {
      summary = `Next order · ${decisionTitle(id("nextKind")) ?? "Awaiting decision"}`;
    } else if (kind === "movement.transport_landed") {
      if (data["transportLostToDamage"] === true) notes.push("Transport lost to damage");
    } else if (kind === "movement.foot_completed") {
      const from = locations.get(id("originEnvironId"));
      if (from) notes.push(`From ${from.name}`);
    } else if (kind === "detection.resolved" && ship) {
      notes.push(ship);
    } else if (kind === "pdb.voluntary_reduction") {
      const world = planets.find((p) => p.id === id("planetId"))?.name;
      summary = `${world ? world + " · " : ""}Defense base reduced`;
      if (typeof data["toLevel"] === "number") notes.push(`Now level ${data["toLevel"]}`);
    } else if (kind === "possession.acquired") {
      summary = `${owner ?? "Operative"} acquired ${item ?? "equipment"}`;
    } else if (kind === "transport.damaged") {
      summary = `${ship ?? "Transport"} damaged`;
    } else if (kind === "reinforcement.placed") {
      const unit = catalog.units.find((u) => u.id === id("templateId"));
      if (unit) notes.push(unit.name);
      if (data["downgradedByPdbRepair"] === true) notes.push("Reduced after base repair");
    }
    if (kind === "movement.transport_landed" || kind === "movement.foot_completed") {
      const party = data[kind === "movement.transport_landed" ? "survivorIds" : "operativeIds"];
      if (Array.isArray(party)) {
        for (const member of party) {
          const name = typeof member === "string" && characters.get(member);
          if (name) notes.push(name);
        }
      }
    }
    const previous = parent === null ? null : summaries.get(parent);
    const cause = previous ? `After #${parent} · ${previous}` : null;
    summaries.set(seq, summary);
    return {
      seq, kind, phase: "phase" in event ? event.phase : null,
      turn, topic: topicFor(kind), actor, summary, note: notes.join(" · "), cause, location,
    };
  });
}
