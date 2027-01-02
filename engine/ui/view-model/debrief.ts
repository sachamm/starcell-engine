import type { EventLogEntry, ObservedState, PublicCatalog, Role } from "../../core/client.js";
import type { ObservedDriftStackV2, ObservedOrbitBoxV2 } from "../../core/observation.js";
import type { ObservedOperative } from "../../core/projection/types.js";
import type { TerminalOutcomeViewModel } from "./live-decision.js";
import { formatLoyaltyLevel } from "./odds-card.js";
import type { PlaybackLogEntry } from "./playback.js";
import { buildFieldLog } from "./field-log.js";

export interface ReplayEntry {
  readonly seq: number;
  readonly kind: string;
  readonly turn: number;
  readonly phase: string;
  readonly side: Role | null;
  readonly label: string;
  readonly highlight: boolean;
}

type Objective = NonNullable<NonNullable<PublicCatalog["instantVictory"]>["insurgent"]>;

export function sideName(role: Role): string {
  return role === "insurgent" ? "Insurgent" : "Hegemony";
}

function planetName(catalog: PublicCatalog, id: string) {
  return catalog.systems.flatMap(s => s.planets).find(p => p.id === id)?.name ?? "the designated planet";
}

// Describe the public objective, never guess which branch of a compound
// objective triggered or infer a hidden roster from the scenario catalog.
function objectiveText(goal: Objective, catalog: PublicCatalog): string {
  switch (goal.kind) {
    case "all_of":
    case "any_of": {
      const parts = goal.predicates.map(p => {
        const text = objectiveText(p, catalog);
        return (p.kind === "all_of" || p.kind === "any_of") && goal.kind !== p.kind ? `(${text})` : text;
      });
      return parts.join(goal.kind === "all_of" ? " and " : " or ");
    }
    case "any_planet_controlled": return `the ${sideName(goal.role)} side controls at least one planet`;
    case "all_planets_controlled": return `the ${sideName(goal.role)} side controls every planet`;
    case "specific_planet_plus_others_controlled":
      return `the ${sideName(goal.role)} side controls ${planetName(catalog, goal.planetId)}` +
        (goal.otherCount ? ` and at least ${goal.otherCount} other planet${goal.otherCount === 1 ? "" : "s"}` : "");
    case "min_operatives_neutralized":
      return `${goal.count === "all" ? "all" : "at least " + goal.count} ${sideName(goal.targetRole)} operative${goal.count === 1 ? " is" : "s are"} captured or eliminated`;
    case "multi_named_planets_plus_others_controlled":
      return `the ${sideName(goal.role)} side controls ${goal.planetIds.map(id => planetName(catalog, id)).join(", ")} and at least ${goal.otherCount} other planets`;
    case "active_military_unit_count":
      return `the ${sideName(goal.role)} side has ${goal.op === "eq" ? "exactly" : goal.op === "gte" ? "at least" : "at most"} ${goal.count} active military units`;
    case "hq_revealed": return "headquarters is exposed";
    case "controlled_planet_count":
      return `the ${sideName(goal.role)} side controls ${goal.op === "eq" ? "exactly" : goal.op === "gte" ? "at least" : "at most"} ${goal.count} planet${goal.count === 1 ? "" : "s"}`;
  }
}

export function debriefReason(outcome: TerminalOutcomeViewModel, view: ObservedState, catalog: PublicCatalog) {
  const code = view.terminalOutcome?.reason;
  if (code === "concession" && outcome.winner !== "draw") {
    return `${outcome.winner === view.viewerRole ? "Your opponent" : "You"} conceded on turn ${view.turn}. Victory points did not decide this match.`;
  }
  if (code === "instant_victory" && outcome.winner !== "draw") {
    const winningPredicateId = view.terminalOutcome?.winningPredicateId;
    if (winningPredicateId !== undefined && catalog.victoryConditionAst !== undefined) {
      const matched = catalog.victoryConditionAst.instantPredicates.find(
        (p) => p.id === winningPredicateId,
      );
      if (matched !== undefined) {
        return `Instant victory applies when ${objectiveText(matched.condition, catalog)}.`;
      }
      const running = catalog.victoryConditionAst.runningTerritorialSchedule;
      if (running !== undefined && running.id === winningPredicateId) {
        return `Instant victory applies when the ${sideName(running.role)} side reaches the territorial threshold (${running.threshold} VP).`;
      }
    }
    const objective = catalog.instantVictory?.[outcome.winner];
    return objective
      ? `Instant victory applies when ${objectiveText(objective, catalog)}.`
      : "Instant victory. The scenario objective was met.";
  }
  if (code === "turn_limit_vp") {
    const difference = outcome.finalVp - outcome.vpThreshold;
    return `At the turn limit, the Insurgent side ${difference === 0 ? "met its target exactly"
      : difference > 0 ? `exceeded its target by ${difference} VP`
      : `fell ${-difference} VP short of its target`}.`;
  }
  return outcome.reason.replaceAll("_", " ");
}

type ObservedWithSpace = ObservedState & {
  readonly orbits?: Readonly<Record<string, ObservedOrbitBoxV2>>;
  readonly driftStacks?: readonly ObservedDriftStackV2[];
  readonly eliminatedOperativesByRole?: Readonly<Record<Role, number>>;
  readonly retiredSubstituteCountByRole?: Readonly<Record<Role, number>>;
};

function collectUniqueOperatives(view: ObservedState): readonly ObservedOperative[] {
  const v2 = view as ObservedWithSpace;
  const byId = new Map<string, ObservedOperative>();
  for (const planet of view.planets ?? []) {
    for (const env of planet.environs) {
      for (const op of env.operatives) {
        if (!byId.has(op.id)) byId.set(op.id, op);
      }
    }
  }
  if (v2.orbits !== undefined) {
    for (const orbit of Object.values(v2.orbits)) {
      for (const op of orbit.operatives) {
        if (!byId.has(op.id)) byId.set(op.id, op);
      }
    }
  }
  if (v2.driftStacks !== undefined) {
    for (const stack of v2.driftStacks) {
      for (const op of stack.operatives) {
        if (!byId.has(op.id)) byId.set(op.id, op);
      }
    }
  }
  return [...byId.values()];
}

export function finalPosition(view: ObservedState, catalog: PublicCatalog) {
  const planets = view.planets ?? [];
  const v2 = view as ObservedWithSpace;
  const operatives = collectUniqueOperatives(view);
  const elimCounts = view.eliminatedOperativeCountsByRole ?? v2.eliminatedOperativesByRole;
  const retired = v2.retiredSubstituteCountByRole;
  return {
    planets: planets.map(planet => ({
      name: planetName(catalog, planet.id),
      controller: planet.actualController,
      status: planet.controlState === "rebellion" ? "In rebellion"
        : planet.controlState === "rebellion_stopped" ? "Rebellion stopped"
        : planet.loyalty === null ? "Loyalty locked" : formatLoyaltyLevel(planet.loyalty),
    })),
    factions: (["insurgent", "hegemony"] as const).map(role => ({
      role,
      held: planets.filter(p => p.actualController === role).length,
      killed: elimCounts?.[role] ??
        (operatives.filter(o => o.role === role && o.lane === "eliminated").length +
          (retired?.[role] ?? 0)),
      captured: operatives.filter(o => o.role === role && o.lane === "prisoner").length,
      intel: view.turnContext?.intelObjective[role],
    })),
  };
}

const phaseNames: Readonly<Record<string, string>> = {
  setup_purchase_deploy: "Deployment", setup_characters_possessions: "Character setup",
  setup_hq_select: "HQ setup", reinforcements_and_fp: "Reinforcements", active_healing: "Healing",
  interplanetary_movement: "Interplanetary movement", stationary_interception: "Interception",
  space_combat: "Space combat", hq_transit_init: "HQ transit", character_movement: "Character movement",
  surface_movement_and_landings: "Surface movement", enemy_reaction: "Reaction",
  environ_military_combat: "Military combat", orbit_reorganization: "Orbit reorganization",
  opposing_search: "Search", active_missions: "Missions", end_of_player_turn: "End of player turn",
  control_checkpoint_recheck: "HQ recheck", control_checkpoint_cleanup: "Control conversion",
  control_checkpoint_victory: "Victory check", control_checkpoint_cooldown: "Cooldown",
  setup: "Deployment", turn_start_heal: "Turn start", movement: "Movement",
  reaction: "Reaction", military_combat: "Military combat", search: "Search",
  mission: "Missions", turn_end_heal: "Recovery", interphase: "Interphase", game_over: "Outcome",
};

const keyKinds = new Set([
  "game.ended", "game.conceded", "session.concede", "planet.control_transition", "planet.popular_surge",
  "planet.loyalty_shifted", "planet.loyalty_set", "planet.rebellion_stopped", "rebellion.started",
  "operative.killed", "operative.captured", "operative.recruited", "mission.aborted", "missions.stopped",
  "search.resolved", "detection.resolved", "detection.orbital_resolved", "combat.resolved",
  "military_combat.rolled", "military_combat.mutual_elimination",
  "opcombat.round_resolved", "opcombat.roundResolved", "defense_fire.resolved", "movement.transport_landed",
  "transport.destroyed_in_detection", "unit.eliminated", "unit.eliminated_in_transit", "units.eliminated",
  "units.subverted", "custody.prisoner_freed", "prisoners.freed",
  "space.combat_resolved", "space.battle_resolved", "space.raking_fire_resolved", "space.fleet_detach_resolved",
  "space.hyperjump_resolved", "space.interception_resolved", "space.drift_recovered",
  "landing.blockade_resolved", "landing.completed",
  "hq.disclosed", "hq.mandatory_disclosure", "hq.relocation_confirmed", "hq.relocation_initiated",
  "hq.swept", "hq.destroyed", "hq.destroyed_tier3", "military.hq_sweep_strength_revealed",
  "mission.orbital_rescue", "province.sovereign_summoned", "province.domino_shifted",
  "province.pdb_upgraded", "province.units_purchased",
]);

export interface ReplayActivityOptions {
  readonly replayFloorObsSeq?: number;
  readonly replayFloorTurn?: number;
  readonly totalAuthoritativeActions?: number;
}

const COMBAT_ACTIVITY_KINDS = new Set([
  "combat.resolved",
  "military_combat.rolled",
  "opcombat.round_resolved",
  "opcombat.roundResolved",
  "space.combat_resolved",
  "space.battle_resolved",
  "space.raking_fire_resolved",
  "space.fleet_detach_resolved",
]);

const SEARCH_ACTIVITY_KINDS = new Set([
  "search.resolved",
  "hq.swept",
]);

const POLITICAL_ACTIVITY_KINDS = new Set([
  "planet.control_transition",
  "planet.loyalty_shifted",
  "planet.loyalty_set",
  "province.domino_shifted",
  "rebellion.started",
  "planet.rebellion_stopped",
]);

/** Count resolved events, excluding decisions, passes and follow-up casualty reports. */
export function replayActivity(
  entries: readonly ReplayEntry[],
  options?: ReplayActivityOptions,
): string {
  let rounds = 0;
  let searches = 0;
  let shifts = 0;
  for (const { kind } of entries) {
    if (SEARCH_ACTIVITY_KINDS.has(kind)) searches++;
    if (COMBAT_ACTIVITY_KINDS.has(kind)) rounds++;
    if (POLITICAL_ACTIVITY_KINDS.has(kind)) shifts++;
  }
  const counts = [
    rounds && `${rounds} combat round${rounds === 1 ? "" : "s"}`,
    searches && `${searches} search${searches === 1 ? "" : "es"}`,
    shifts && `${shifts} political change${shifts === 1 ? "" : "s"}`,
  ].filter(Boolean);

  if (options?.replayFloorObsSeq !== undefined && options.replayFloorObsSeq > 0) {
    const retainedPrefix =
      options.replayFloorTurn !== undefined
        ? `Retained from Turn ${options.replayFloorTurn}`
        : `Retained from event #${options.replayFloorObsSeq}`;
    const fullTotal =
      options.totalAuthoritativeActions !== undefined
        ? `${options.totalAuthoritativeActions} total match action${options.totalAuthoritativeActions === 1 ? "" : "s"}`
        : null;
    return [retainedPrefix, ...counts, fullTotal].filter(Boolean).join(" · ");
  }
  return counts.join(" · ");
}

export function normalizeReplayEntrySeq(seq: number, latestObsSeq: number): number {
  return seq < 0 ? latestObsSeq : seq;
}

/** Both streams are already projected for this seat. Prefer the event log for
 * turn and phase provenance, and never duplicate an event after loading a save. */
export function buildReplay(
  events: readonly EventLogEntry[], playback: readonly PlaybackLogEntry[],
  view: ObservedState, catalog: PublicCatalog, outcome: TerminalOutcomeViewModel,
  options?: { readonly latestObsSeq?: number },
): ReplayEntry[] {
  const result: ReplayEntry[] = [];
  let ended = false;
  const visible = (event: { readonly seq: number }) => view.eventCursor === undefined || event.seq <= view.eventCursor;
  for (const event of buildFieldLog(view, catalog, events.filter(visible), playback.filter(visible))) {
    const final = ["game.ended", "game.conceded", "session.concede"].includes(event.kind);
    ended ||= final;
    result.push({
      seq: event.seq, kind: event.kind, turn: final ? view.turn : event.turn,
      phase: final ? "Outcome" : phaseNames[event.phase ?? ""] ?? event.topic,
      side: event.actor,
      label: final ? outcome.headline : [event.summary, event.note].filter(Boolean).join(" · "),
      highlight: keyKinds.has(event.kind),
    });
  }
  // A concession ends the match without appending a board event. Map the
  // synthetic outcome entry directly to `latestObsSeq` (never `-1`).
  if (!ended && view.terminalOutcome) {
    const lastEntrySeq = result.length > 0 ? result[result.length - 1]!.seq : 0;
    const latestObsSeq = options?.latestObsSeq ?? view.eventCursor ?? lastEntrySeq;
    result.push({
      seq: normalizeReplayEntrySeq(-1, latestObsSeq),
      kind: "outcome",
      turn: view.turn,
      phase: "Outcome",
      side: null,
      label: outcome.headline,
      highlight: true,
    });
  }
  return result;
}
