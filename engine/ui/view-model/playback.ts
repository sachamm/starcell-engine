import type { Tier2DecisionKind } from "../../core/decisions.js";
import type { RetainedPlaybackWindow } from "../../core/client.js";
import { foldObservations } from "../../core/observation.js";
import { resolveCharacterDef } from "../../core/character-resolve.js";
import type {
  ObservedState,
  PresentationBeat,
  PublicCatalog,
  Role,
  ViewUpdate,
  ViewVersion,
} from "../../core/client.js";
import { formatLoyaltyLevel } from "./odds-card.js";

/**
 * Immutable step-by-step playback queue for PresentationBeat streams (v5 §5.3).
 * Guarantees that Skip, Instant, Fast, and Normal converge to the exact same
 * final displayedObserved state, applied log entries, and causal breadcrumbs.
 * Compiles under tsconfig.sim.json (zero DOM / timers / Node globals).
 */

export type PlaybackSpeed = "Normal" | "Fast" | "Instant" | "Skip";

export const PLAYBACK_SPEEDS: readonly PlaybackSpeed[] = [
  "Normal",
  "Fast",
  "Instant",
  "Skip",
] as const;

export const PLAYBACK_DELAY_MS: Readonly<Record<PlaybackSpeed, number>> = {
  Normal: 650,
  Fast: 220,
  Instant: 0,
  Skip: 0,
};

export interface PlaybackLogEntry {
  readonly beatId: string;
  readonly seq: number;
  readonly kind: string;
  readonly actorRole: Role | null;
  readonly summary: string;
  readonly causalParentSeq: number | null;
  readonly procedureRoot: string | null;
  readonly breadcrumb: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface PlaybackState {
  readonly paused: boolean;
  readonly historyCursor: number | null;
  readonly speed: PlaybackSpeed;
  readonly queue: readonly PresentationBeat[];
  readonly applied: readonly PlaybackLogEntry[];
  readonly currentBeat: PresentationBeat | null;
  readonly latestView: ViewVersion | null;
  readonly latestObserved: ObservedState | null;
  readonly displayedObserved: ObservedState | null;
  readonly inputUnlocked: boolean;
  readonly lastAnnouncement: string;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function lookupPlanetName(catalog: PublicCatalog | null | undefined, planetId: string | null): string {
  if (planetId === null) return "planet";
  if (catalog !== null && catalog !== undefined) {
    for (const sys of catalog.systems) {
      const p = sys.planets.find((pl) => pl.id === planetId);
      if (p !== undefined) return p.name;
    }
  }
  return planetId;
}

function lookupEnvironName(catalog: PublicCatalog | null | undefined, environId: string | null): string {
  if (environId === null) return "environ";
  if (catalog !== null && catalog !== undefined) {
    for (const sys of catalog.systems) {
      for (const p of sys.planets) {
        const env = p.environs.find((e) => e.id === environId);
        if (env !== undefined) return `${p.name} — ${env.name}`;
      }
    }
  }
  return environId;
}

function lookupOperativeName(catalog: PublicCatalog | null | undefined, operativeId: string | null): string {
  if (operativeId === null) return "operative";
  if (catalog !== null && catalog !== undefined) {
    const ch = resolveCharacterDef(catalog, { id: operativeId });
    if (ch !== undefined) return ch.name;
  }
  return operativeId;
}

function lookupPossessionName(catalog: PublicCatalog | null | undefined, possessionId: string | null): string {
  if (possessionId === null) return "item";
  if (catalog !== null && catalog !== undefined) {
    const item = catalog.possessions.find((p) => p.id === possessionId);
    if (item !== undefined) return item.name;
  }
  return possessionId;
}

function lookupTransportName(catalog: PublicCatalog | null | undefined, transportId: string | null): string {
  if (transportId === null) return "transport";
  if (catalog !== null && catalog !== undefined) {
    const tr = catalog.transports.find((t) => t.id === transportId);
    if (tr !== undefined) return tr.name;
  }
  return transportId;
}

function formatDetectionOutcomeLabel(outcome: string | null): string {
  switch (outcome) {
    case "U":
      return "Undetected (U)";
    case "D":
      return "Detected (D)";
    case "Dd":
      return "Detected & Damaged (Dd)";
    case "E":
      return "Eliminated (E)";
    default:
      return outcome ?? "Resolved";
  }
}

function formatControlStateName(state: string | null): string {
  switch (state) {
    case "hegemony_controlled":
      return "Hegemony Controlled";
    case "rebellion":
      return "Rebellion";
    case "insurgent_controlled":
      return "Insurgent Controlled";
    case "rebellion_stopped":
      return "Rebellion Stopped";
    default:
      return state ?? "Unknown";
  }
}

function humanizeEventKind(kind: string): string {
  return kind
    .split(/[._]+/)
    .filter((part) => part.length > 0)
    .map((part) => `${part[0]!.toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

const provinceOrders: Readonly<Record<Tier2DecisionKind, string>> = {
  "province.purchaseUnits": "Unit purchases",
  "province.upgradePdb": "Planetary defense upgrade",
  "province.deployReinforcements": "Reinforcement deployment",
  "province.repairPossession": "Repair order",
  "province.summonSovereign": "Sovereign summons",
  "province.orbitalRescue": "Orbital prisoner rescue",
  "space.move": "Fleet movement",
  "space.hyperjump": "Hyperjump order",
  "space.recoverDrift": "Drift recovery",
  "space.interceptEntryExit": "Transit interception",
  "space.interceptStationary": "Stationary interception",
  "space.declareBattle": "Space battle declaration",
  "space.nameLeader": "Fleet leader selection",
  "space.combatPosture": "Fleet combat posture",
  "space.allocateLosses": "Fleet losses allocated",
  "space.fleetDetachAttack": "Fleet detachment attack",
  "space.rakeFire": "Raking fire",
  "space.reorganizeOrbit": "Orbit reorganized",
  "space.loadTransport": "Transport loading",
  "space.unloadTransport": "Transport unloading",
  "space.transferCharacters": "Character transfer",
  "landing.surfaceMove": "Surface movement",
  "landing.blockadeSelect": "Blockade selection",
  "landing.determinedAssault": "Determined assault",
  "hq.setupSelect": "HQ placement",
  "hq.initiateRelocation": "HQ relocation order",
  "hq.sweep": "HQ sweep",
};

/**
 * Pure human-readable formatter for PresentationBeats and EventLogEntries.
 * Surfaces die rolls, outcomes, wounds, and loyalty shifts with catalog-resolved
 * names instead of bare event kinds like "search.resolved".
 */
export function formatBeatSummary(
  kind: string,
  detail: Readonly<Record<string, unknown>>,
  catalog?: PublicCatalog | null,
): string {
  if (Object.hasOwn(provinceOrders, kind)) return provinceOrders[kind as Tier2DecisionKind];
  switch (kind) {
    case "search.resolved": {
      const env = lookupEnvironName(catalog, asString(detail["environId"]));
      const rawType = asString(detail["searchType"]);
      const typeLabel =
        rawType === "military"
          ? "Military search"
          : rawType === "operative"
            ? "Operative search"
            : "Search";
      const die = asNumber(detail["die"]);
      const searchVal = asNumber(detail["searchValue"]);
      const hidingVal = asNumber(detail["hidingValue"]);
      const found = detail["found"] === true;
      const stats =
        searchVal !== null && hidingVal !== null ? ` (${searchVal} vs ${hidingVal})` : "";
      const rollPart = die !== null ? `rolled ${die}${stats}` : `auto${stats}`;
      return `${typeLabel} in ${env}: ${rollPart} — ${found ? "Found" : "Evaded"}`;
    }
    case "detection.resolved": {
      const planet = lookupPlanetName(catalog, asString(detail["planetId"]));
      const die = asNumber(detail["die"]);
      const col = asString(detail["column"]) ?? asString(detail["columnKey"]);
      const outcome = formatDetectionOutcomeLabel(asString(detail["outcome"]));
      const rollPart =
        die !== null
          ? `rolled ${die}${col !== null ? ` (Col ${col})` : ""}`
          : col !== null
            ? `Col ${col}`
            : "checked";
      return `Detection on ${planet}: ${rollPart} — ${outcome}`;
    }
    case "detection.declined":
    case "detection.skipped": {
      const planet = lookupPlanetName(catalog, asString(detail["planetId"]));
      return kind === "detection.declined"
        ? `Detection declined on ${planet}`
        : `Detection skipped on ${planet}`;
    }
    case "defense_fire.resolved": {
      const planet = lookupPlanetName(catalog, asString(detail["planetId"]));
      const die = asNumber(detail["die"]);
      const col = asString(detail["column"]) ?? asString(detail["columnKey"]);
      const losses = asNumber(detail["movingUnitLosses"]) ?? 0;
      const baseDmg = asString(detail["returnBaseDamage"]);
      const rollPart =
        die !== null ? `rolled ${die}${col !== null ? ` (${col})` : ""}` : "resolved";
      const basePart =
        baseDmg !== null && baseDmg !== "none" ? `, base ${baseDmg}` : "";
      return `Defense fire on ${planet}: ${rollPart} — ${losses} SP moving loss${basePart}`;
    }
    case "defense_fire.declined": {
      const planet = lookupPlanetName(catalog, asString(detail["planetId"]));
      return `Defense fire held on ${planet}`;
    }
    case "military_combat.rolled":
    case "combat.resolved": {
      const env = lookupEnvironName(catalog, asString(detail["environId"]));
      const die = asNumber(detail["die"]) ?? asNumber(detail["combatRoll"]);
      const col = asString(detail["column"]) ?? asString(detail["columnKey"]);
      const attLoss = asNumber(detail["attackerLoss"]) ?? asNumber(detail["attackerLossPoints"]) ?? 0;
      const defLoss = asNumber(detail["defenderLoss"]) ?? asNumber(detail["defenderLossPoints"]) ?? 0;
      const rollPart =
        die !== null ? `rolled ${die}${col !== null ? ` (${col})` : ""}` : "resolved";
      return `Military combat in ${env}: ${rollPart} — attacker ${attLoss} SP, defender ${defLoss} SP losses`;
    }
    case "military_combat.mutual_elimination": {
      const env = lookupEnvironName(catalog, asString(detail["environId"]));
      return `Military combat in ${env}: mutual elimination`;
    }
    case "opcombat.rolled": {
      const round = asNumber(detail["round"]);
      const col = asString(detail["column"]);
      const attRoll = asNumber(detail["attackerRoll"]);
      const defRoll = asNumber(detail["defenderRoll"]);
      const defWounds = asNumber(detail["defenderWounds"]) ?? 0;
      const roundPart = round !== null ? `Round ${round}` : "Round";
      const rollPart =
        attRoll !== null && defRoll !== null
          ? `rolls ${attRoll}/${defRoll}`
          : attRoll !== null
            ? `rolled ${attRoll}`
            : "rolled";
      const colPart = col !== null ? ` (${col})` : "";
      return `Operative combat ${roundPart}${colPart}: ${rollPart} — allocate ${defWounds}W to defenders`;
    }
    case "opcombat.round_resolved": {
      const round = asNumber(detail["round"]);
      const col = asString(detail["column"]);
      const attRoll = asNumber(detail["attackerRoll"]);
      const defRoll = asNumber(detail["defenderRoll"]);
      const defWounds = asNumber(detail["defenderWounds"]) ?? 0;
      const attWounds = asNumber(detail["attackerWounds"]) ?? 0;
      const captures = asNumber(detail["captures"]) ?? 0;
      const roundPart = round !== null ? `Round ${round}` : "Round";
      const rollPart =
        attRoll !== null && defRoll !== null
          ? `rolls ${attRoll}/${defRoll}`
          : attRoll !== null
            ? `rolled ${attRoll}`
            : "resolved";
      const colPart = col !== null ? ` (${col})` : "";
      const capPart = captures > 0 ? `, ${captures} captured` : "";
      return `Operative combat ${roundPart}${colPart}: ${rollPart} — defender ${defWounds}W, attacker ${attWounds}W${capPart}`;
    }
    case "operative.wounded": {
      const op = lookupOperativeName(catalog, asString(detail["operativeId"]));
      const added = asNumber(detail["woundsAdded"]) ?? asNumber(detail["wounds"]);
      const total = asNumber(detail["totalWounds"]);
      const addedPart = added !== null ? `${added} wound(s)` : "wounded";
      const totalPart = total !== null ? ` (total ${total}W)` : "";
      return `${op} took ${addedPart}${totalPart}`;
    }
    case "operative.killed": {
      const op = lookupOperativeName(catalog, asString(detail["operativeId"]));
      return `${op} eliminated`;
    }
    case "operative.captured": {
      const op = lookupOperativeName(catalog, asString(detail["operativeId"]));
      return `${op} captured`;
    }
    case "operative.disabled": {
      const op = lookupOperativeName(catalog, asString(detail["operativeId"]));
      return `${op} disabled`;
    }
    case "operative.recruited": {
      const op = lookupOperativeName(catalog, asString(detail["operativeId"]));
      return `${op} recruited`;
    }
    case "operatives.healed":
    case "turn.natural_healing": {
      const ids = Array.isArray(detail["operativeIds"])
        ? (detail["operativeIds"] as readonly unknown[]).filter((v): v is string => typeof v === "string")
        : [];
      if (ids.length > 0) {
        const names = ids.map((id) => lookupOperativeName(catalog, id)).join(", ");
        return `Healed: ${names}`;
      }
      const opId = asString(detail["operativeId"]);
      if (opId !== null) {
        return `Healed ${lookupOperativeName(catalog, opId)}`;
      }
      return kind === "turn.natural_healing" ? "Natural healing resolved" : "Active healing resolved";
    }
    case "planet.loyalty_shifted":
    case "planet.loyalty_set": {
      const planet = lookupPlanetName(catalog, asString(detail["planetId"]));
      const fromVal = asNumber(detail["from"]);
      const toVal = asNumber(detail["to"]) ?? asNumber(detail["level"]);
      const coup = detail["coupMarker"] === true ? " (Coup marker placed)" : "";
      if (fromVal !== null && toVal !== null) {
        return `${planet} loyalty shifted ${formatLoyaltyLevel(fromVal)} → ${formatLoyaltyLevel(toVal)}${coup}`;
      }
      if (toVal !== null) {
        return `${planet} loyalty set to ${formatLoyaltyLevel(toVal)}${coup}`;
      }
      return `${planet} loyalty updated${coup}`;
    }
    case "planet.control_transition": {
      const planet = lookupPlanetName(catalog, asString(detail["planetId"]));
      const fromState = formatControlStateName(asString(detail["from"]));
      const toState = formatControlStateName(asString(detail["to"]));
      return `${planet} control: ${fromState} → ${toState}`;
    }
    case "planet.popular_surge": {
      const planet = lookupPlanetName(catalog, asString(detail["planetId"]));
      const envId = asString(detail["environId"]);
      const envPart = envId !== null ? ` (${lookupEnvironName(catalog, envId)})` : "";
      return `Popular Surge on ${planet}${envPart}`;
    }
    case "mission.action_card_drawn": {
      const env = lookupEnvironName(catalog, asString(detail["environId"]));
      const num = asNumber(detail["cardNumber"]);
      const letters = Array.isArray(detail["letters"])
        ? (detail["letters"] as readonly unknown[]).filter((v): v is string => typeof v === "string")
        : [];
      const letterPart = letters.length > 0 ? `[${letters.join(", ")}]` : "no letters";
      const drawNum = asNumber(detail["drawNumber"]);
      const drawLim = asNumber(detail["drawLimit"]);
      const countPart = drawNum !== null && drawLim !== null ? ` (${drawNum}/${drawLim})` : "";
      return `Action card${num !== null ? ` #${num}` : ""}${countPart} in ${env}: ${letterPart}`;
    }
    case "mission.bonus_draw_resolved": {
      const env = lookupEnvironName(catalog, asString(detail["environId"]));
      const code = asString(detail["missionCode"]) ?? "?";
      const cards = Array.isArray(detail["cardIds"]) ? detail["cardIds"].length : 0;
      const matched = asNumber(detail["matchedCount"]) ?? 0;
      const total = asNumber(detail["newTotalLetters"]);
      const blocked = detail["blockedByLoyalty"] === true;
      if (blocked) {
        return `Bonus draws for ${code} in ${env}: ${cards} drawn — blocked until Unrest (-2)`;
      }
      return `Bonus draws for ${code} in ${env}: ${cards} drawn, +${matched} match${matched === 1 ? "" : "es"}${total !== null ? ` (${total} total)` : ""}`;
    }
    case "mission.letter_ignored_loyalty":
    case "mission.letter_ignored": {
      const loyalty = asNumber(detail["loyalty"]);
      const label = loyalty !== null ? formatLoyaltyLevel(loyalty) : "not Unrest";
      return `R drawn, not counted: loyalty was ${label}`;
    }
    case "mission.aborted": {
      const code = asString(detail["missionCode"]);
      const reason = asString(detail["reason"]);
      return `Mission${code !== null ? ` ${code}` : ""} aborted${reason !== null ? ` (${reason})` : ""}`;
    }
    case "possession.breakdown_roll": {
      const item = lookupPossessionName(catalog, asString(detail["possessionId"]));
      const roll = asNumber(detail["roll"]) ?? asNumber(detail["die"]);
      const broke = detail["brokeDown"] === true;
      return `${item} breakdown roll${roll !== null ? ` ${roll}` : ""}: ${broke ? "Broke down" : "Intact"}`;
    }
    case "camp.sweep_resolved": {
      const env = lookupEnvironName(catalog, asString(detail["environId"]));
      const revealed = asNumber(detail["revealedStrength"]);
      const threshold = asNumber(detail["threshold"]);
      const removed = detail["campRemoved"] === true;
      const ratio = revealed !== null && threshold !== null ? ` (${revealed}/${threshold} SP)` : "";
      return `Camp sweep in ${env}${ratio}: ${removed ? "Camp removed" : "Camp held"}`;
    }
    case "pdb.repaired":
    case "planet.pdb_status_changed":
    case "planet.pdb_level_changed": {
      const planet = lookupPlanetName(catalog, asString(detail["planetId"]));
      const status = asString(detail["status"]) ?? asString(detail["to"]);
      const level = asNumber(detail["level"]) ?? asNumber(detail["to"]);
      if (kind === "pdb.repaired") return `${planet} Defense Base repaired`;
      if (level !== null) return `${planet} Defense Base set to Level ${level}`;
      return `${planet} Defense Base ${status !== null ? status.toUpperCase() : "updated"}`;
    }
    case "movement.transport_landed":
    case "movement.foot_completed":
    case "movement.escort_landed": {
      const dest = lookupEnvironName(
        catalog,
        asString(detail["destinationEnvironId"]) ?? asString(detail["environId"]),
      );
      const transportId = asString(detail["transportId"]);
      if (kind === "movement.transport_landed" && transportId !== null) {
        return `${lookupTransportName(catalog, transportId)} landed at ${dest}`;
      }
      if (kind === "movement.foot_completed") {
        return `Surface move completed to ${dest}`;
      }
      return `Movement completed to ${dest}`;
    }
    case "reaction.moved": {
      const dest = lookupEnvironName(
        catalog,
        asString(detail["destinationEnvironId"]) ?? asString(detail["environId"]),
      );
      return `Reaction move to ${dest}`;
    }
    case "rebellion.started": {
      const planet = lookupPlanetName(catalog, asString(detail["planetId"]));
      return `Rebellion started on ${planet}`;
    }
    case "turn.advanced": {
      const turn = asNumber(detail["turn"]);
      return turn !== null ? `Advanced to Turn ${turn}` : "Turn advanced";
    }
    case "game.ended": {
      const winner = asString(detail["winner"]);
      const code = asString(detail["reason"]);
      const reason = code === "turn_limit_vp" ? "VP at the turn limit" : code?.replaceAll("_", " ") ?? null;
      const winnerLabel =
        winner === "insurgent"
          ? "Insurgent Victory"
          : winner === "hegemony"
            ? "Hegemony Victory"
            : winner !== null
              ? winner
              : "Complete";
      return `Match ended — ${winnerLabel}${reason !== null ? ` (${reason})` : ""}`;
    }
    case "space.hyperjump_resolved": return "Hyperjump resolved";
    case "space.fleet_detach_resolved": return "Fleet detachment attack resolved";
    case "space.raking_fire_resolved": return "Raking fire resolved";
    case "space.transport_unloaded": return "Transport unloaded";
    case "detection.orbital_resolved": return "Orbital detection resolved";
    case "military.hyperjump_strength_revealed": return "Hyperjump force strength revealed";
    case "military.hq_sweep_strength_revealed": return "HQ sweep strength revealed";
    case "landing.blockade_resolved": return "Landing blockade resolved";
    case "landing.completed": return "Landing completed";
    case "landing.surface_moved": return "Surface move completed";
    case "hq.automatic_exclusions": return "HQ search area narrowed";
    case "hq.disclosed":
    case "hq.mandatory_disclosure": return "HQ location disclosed";
    case "hq.destroyed_tier3": return "HQ destroyed";
    case "hq.relocation_confirmed": return "HQ relocation confirmed";
    case "hq.relocation_initiated": return "HQ relocation started";
    case "hq.setup_selected": return "HQ placement completed";
    case "hq.swept": return "HQ sweep resolved";
    case "economy.reinforcementDeferred": return "Reinforcement deferred";
    case "economy.reinforcementWithheld": return "Reinforcement withheld";
    case "economy.subversionReplacementWithheld": return "Replacement unit withheld";
    case "rebellion.withheld_placed": return "Withheld units deployed";
    case "mission.orbital_rescue": return "Orbital rescue resolved";
    case "mission.dice_rolled": return "Mission dice rolled";
    case "pdb.voluntary_reduction": return "Planetary defenses reduced";
    case "sovereign.assassinated": return "Sovereign assassinated";
    case "sovereign.summoned": return "Sovereign summoned";
    case "possession.repaired": return "Possession repaired";
    case "transport.destroyed_in_detection": return "Transport destroyed during detection";
    case "transport.non_repairable_returned_to_deck": return "Unrepairable transport returned";
    case "unit.eliminated": return "Military unit eliminated";
    case "opcombat.break_off": return "Break-off resolved";
    case "opcombat.captures_negated": return "Capture prevented";
    case "possession.capture_negated": return "Possession prevented capture";
    case "possession.activated": return "Possession activated";
    case "possession.expended": return "Possession expended";
    case "possession.destroyed": return "Possession destroyed";
    case "operative.eliminated": return "Operative eliminated";
    case "reinforcement.forfeited": return "Reinforcement forfeited";
    case "reinforcement.placed": return "Reinforcement deployed";
    case "game.conceded": return "Match conceded";
    default: {
      // New seat events in these families must never echo arbitrary detail into the log.
      if (kind.startsWith("hq.")) return "HQ activity";
      if (kind.startsWith("space.")) return "Space operations";
      if (kind.startsWith("landing.")) return "Landing operations";
      if (kind.startsWith("province.")) return "Province operations";
      const label = humanizeEventKind(kind);
      const parts: string[] = [];
      const envId = asString(detail["environId"]) ?? asString(detail["destinationEnvironId"]);
      const planetId = asString(detail["planetId"]);
      const opId = asString(detail["operativeId"]);
      const die = asNumber(detail["die"]) ?? asNumber(detail["roll"]);
      const outcome = asString(detail["outcome"]);
      const wounds = asNumber(detail["wounds"]) ?? asNumber(detail["woundsAdded"]);
      if (envId !== null) {
        parts.push(lookupEnvironName(catalog, envId));
      } else if (planetId !== null) {
        parts.push(lookupPlanetName(catalog, planetId));
      }
      if (opId !== null) {
        parts.push(lookupOperativeName(catalog, opId));
      }
      if (die !== null) {
        parts.push(`rolled ${die}`);
      }
      if (outcome !== null) {
        parts.push(outcome);
      }
      if (wounds !== null) {
        parts.push(`${wounds}W`);
      }
      return parts.length > 0 ? `${label}: ${parts.join(" · ")}` : label;
    }
  }
}

/**
 * Uses a pre-authored beat/event summary when it is already human-readable,
 * and falls back to `formatBeatSummary(kind, detail, catalog)` whenever the
 * raw summary is empty or equals the bare event kind (e.g. "search.resolved").
 */
export function resolveBeatDisplaySummary(
  kind: string,
  rawSummary: string,
  detail: Readonly<Record<string, unknown>>,
  catalog?: PublicCatalog | null,
): string {
  const trimmed = rawSummary.trim();
  if (trimmed.length > 0 && trimmed !== kind) {
    return trimmed;
  }
  return formatBeatSummary(kind, detail, catalog);
}

export function formatCausalBreadcrumb(
  beat: PresentationBeat,
  applied: readonly PlaybackLogEntry[],
  catalog?: PublicCatalog | null,
): string {
  const displaySummary = resolveBeatDisplaySummary(beat.kind, beat.summary, beat.detail, catalog);
  const parts: string[] = [];
  if (beat.procedureRoot !== null && beat.procedureRoot.length > 0) {
    parts.push(beat.procedureRoot);
  }
  if (beat.causalParentSeq !== null) {
    const parent = applied.find((entry) => entry.seq === beat.causalParentSeq);
    if (parent !== undefined) {
      parts.push(`#${parent.seq} ${parent.summary}`);
    } else {
      parts.push(`#${beat.causalParentSeq}`);
    }
  }
  parts.push(`#${beat.seq} ${displaySummary}`);
  return parts.join(" → ");
}

function toLogEntry(
  beat: PresentationBeat,
  applied: readonly PlaybackLogEntry[],
  catalog?: PublicCatalog | null,
): PlaybackLogEntry {
  const displaySummary = resolveBeatDisplaySummary(beat.kind, beat.summary, beat.detail, catalog);
  return {
    beatId: beat.beatId,
    seq: beat.seq,
    kind: beat.kind,
    actorRole: beat.actorRole,
    summary: displaySummary,
    causalParentSeq: beat.causalParentSeq,
    procedureRoot: beat.procedureRoot,
    breadcrumb: formatCausalBreadcrumb(beat, applied, catalog),
    detail: beat.detail,
  };
}

export function createPlaybackState(
  speed: PlaybackSpeed = "Normal",
  initialObserved: ObservedState | null = null,
  initialView: ViewVersion | null = null,
): PlaybackState {
  return {
    speed,
    paused: false,
    historyCursor: null,
    queue: [],
    applied: [],
    currentBeat: null,
    latestView: initialView,
    latestObserved: initialObserved,
    displayedObserved: initialObserved,
    inputUnlocked: true,
    lastAnnouncement: "",
  };
}

export function skipAllPlaybackBeats(
  state: PlaybackState,
  catalog?: PublicCatalog | null,
): PlaybackState {
  state = { ...state, paused: false, historyCursor: null };
  if (state.queue.length === 0) {
    return {
      ...state,
      displayedObserved: state.latestObserved,
      inputUnlocked: true,
    };
  }
  const nextApplied: PlaybackLogEntry[] = [...state.applied];
  let lastBeat: PresentationBeat | null = state.currentBeat;
  let lastSummary = state.lastAnnouncement;
  for (const beat of state.queue) {
    const entry = toLogEntry(beat, nextApplied, catalog);
    nextApplied.push(entry);
    lastBeat = beat;
    lastSummary = entry.summary;
  }
  return {
    ...state,
    queue: [],
    applied: nextApplied,
    currentBeat: lastBeat,
    displayedObserved: state.latestObserved,
    inputUnlocked: true,
    lastAnnouncement: lastSummary,
  };
}

export function advancePlaybackBeat(
  state: PlaybackState,
  catalog?: PublicCatalog | null,
): PlaybackState {
  if (state.paused) return state;
  const nextBeat = state.queue[0];
  if (nextBeat === undefined) {
    return {
      ...state,
      displayedObserved: state.latestObserved,
      inputUnlocked: true,
    };
  }
  const remaining = state.queue.slice(1);
  const entry = toLogEntry(nextBeat, state.applied, catalog);
  const nextApplied = [...state.applied, entry];
  const drained = remaining.length === 0;
  return {
    ...state,
    queue: remaining,
    applied: nextApplied,
    currentBeat: nextBeat,
    displayedObserved: drained ? state.latestObserved : state.displayedObserved,
    inputUnlocked: drained,
    lastAnnouncement: entry.summary,
  };
}

export function setPlaybackSpeed(
  state: PlaybackState,
  speed: PlaybackSpeed,
  catalog?: PublicCatalog | null,
): PlaybackState {
  const updated: PlaybackState = { ...state, speed };
  if (state.paused) return updated;
  if (speed === "Instant" || speed === "Skip") {
    return skipAllPlaybackBeats(updated, catalog);
  }
  return updated;
}

export function enqueueViewUpdate<R extends Role>(
  state: PlaybackState,
  update: ViewUpdate<R>,
  catalog?: PublicCatalog | null,
): PlaybackState {
  const mergedQueue = [...state.queue, ...update.beats];
  const nextState: PlaybackState = {
    ...state,
    queue: mergedQueue,
    latestView: update.view,
    latestObserved: update.observed,
    displayedObserved: mergedQueue.length === 0 ? update.observed : (state.displayedObserved ?? update.observed),
    inputUnlocked: mergedQueue.length === 0,
  };

  if (state.paused) return { ...nextState, displayedObserved: state.displayedObserved, inputUnlocked: false };
  if (state.speed === "Instant" || state.speed === "Skip") {
    return skipAllPlaybackBeats(nextState, catalog);
  }
  return nextState;
}

export function clampHistoryCursor(window: RetainedPlaybackWindow, seq: number): number {
  return Math.min(window.latestObsSeq, Math.max(window.replayFloorObsSeq,
    Number.isFinite(seq) ? Math.trunc(seq) : window.replayFloorObsSeq));
}

export function playbackCursorForBeat(window: RetainedPlaybackWindow, seq: number): number | null {
  if (seq === -1) return window.latestObsSeq;
  const match = window.timelineCursorMap.find(m => m.domainEventSeq === seq);
  return match ? clampHistoryCursor(window, match.obsSeq) : null;
}

export function foldRetainedPlayback(window: RetainedPlaybackWindow, cursor: number | null) {
  const end = clampHistoryCursor(window, cursor ?? window.latestObsSeq);
  return foldObservations(window.baseObservation, window.v2Deltas
    .filter(event => event.seq > window.replayFloorObsSeq && event.seq <= end)
    .sort((a, b) => a.seq - b.seq));
}

export function formatRetainedHistory(window: RetainedPlaybackWindow): string {
  return window.replayFloorObsSeq > 0 ? `Retained history from Turn ${window.replayFloorTurn}` : "";
}

export function setPlaybackPaused(state: PlaybackState, paused: boolean): PlaybackState {
  const idle = !paused && state.queue.length === 0;
  return { ...state, paused, historyCursor: paused ? state.historyCursor : null,
    displayedObserved: idle ? state.latestObserved : state.displayedObserved, inputUnlocked: idle };
}

export function seekPlaybackHistory(state: PlaybackState, window: RetainedPlaybackWindow,
  cursor: number | null): PlaybackState {
  return cursor === null ? setPlaybackPaused(state, false) :
    { ...setPlaybackPaused(state, true), historyCursor: clampHistoryCursor(window, cursor) };
}
