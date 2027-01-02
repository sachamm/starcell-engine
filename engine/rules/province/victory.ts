import type { InstantVictoryPredicate, PlanetClassWeightsDef, VictoryConditionAstDef } from "../../core/campaign.js";
import type { PlanetControlState, Role } from "../../core/ids.js";
import { oppositeRole } from "../../core/loyalty.js";
import type { ProvinceClock } from "./types.js";

export interface VictoryPlanet {
  readonly planetId: string;
  readonly actualController: Role | "neither" | null;
  readonly controlState: PlanetControlState;
  readonly loyalty: number | null;
  readonly initialLoyalty?: number;
  readonly isCentralSeat?: boolean;
  readonly isFirstProvinceCapital?: boolean;
  readonly isProvincialCapital?: boolean;
  readonly isStarFaringHomeworld?: boolean;
}

export interface VictorySnapshot {
  readonly clock: ProvinceClock;
  readonly planets: readonly VictoryPlanet[];
  readonly operatives: readonly { readonly role: Role; readonly lane: string }[];
  readonly units: readonly { readonly role: Role; readonly status: string; readonly unitClass?: string }[];
  readonly hq?: { readonly mode: string; readonly hqRevealed: boolean };
  readonly retiredSubstituteCountByRole?: Partial<Record<Role, number>>;
  readonly intelMissionVpByRole?: Partial<Record<Role, number>>;
}

type Window = VictoryConditionAstDef["instantPredicates"][number]["evaluationWindow"];
const activeStatuses = new Set(["on_map", "in_orbit", "in_drift", "loaded_cargo", "in_transit", "withheld", "off_map_reserve"]);

export function evaluateProvincePredicate(s: VictorySnapshot, p: InstantVictoryPredicate): boolean {
  const held = (role: Role) => s.planets.filter(x => x.actualController === role).map(x => x.planetId);
  switch (p.kind) {
    case "all_of": return p.predicates.every(child => evaluateProvincePredicate(s, child));
    case "any_of": return p.predicates.some(child => evaluateProvincePredicate(s, child));
    case "any_planet_controlled": return held(p.role).length > 0;
    case "all_planets_controlled": return s.planets.length > 0 && held(p.role).length === s.planets.length;
    case "specific_planet_plus_others_controlled":
    case "multi_named_planets_plus_others_controlled": {
      const named = "planetIds" in p ? p.planetIds : [p.planetId];
      const namedSet = new Set(named);
      if (named.length === 0 || namedSet.size !== named.length) return false;
      const ids = held(p.role);
      return named.every(id => ids.includes(id)) &&
        ids.filter(id => !namedSet.has(id)).length >= p.otherCount;
    }
    case "active_military_unit_count":
    case "controlled_planet_count": {
      const n = p.kind === "controlled_planet_count" ? held(p.role).length :
        s.units.filter(u => u.role === p.role && activeStatuses.has(u.status) &&
          (p.includeSpecialists !== false || u.unitClass !== "specialist_ambush")).length;
      return p.op === "eq" ? n === p.count : p.op === "gte" ? n >= p.count : n <= p.count;
    }
    case "hq_revealed": return s.hq?.mode !== "disabled" && s.hq?.hqRevealed === true;
    case "min_operatives_neutralized": {
      const ops = s.operatives.filter(o => o.role === p.targetRole && o.lane !== "reserve");
      const lost = ops.filter(o => o.lane === "prisoner" || o.lane === "eliminated").length;
      const activeLiving = ops.length - lost;
      const total = lost + (s.retiredSubstituteCountByRole?.[p.targetRole] ?? 0);
      return p.count === "all" ? total > 0 && activeLiving === 0 : total >= p.count;
    }
  }
}

function predicateContainsHqRevealed(p: InstantVictoryPredicate): boolean {
  if (p.kind === "hq_revealed") return true;
  if (p.kind === "all_of" || p.kind === "any_of") {
    return p.predicates.some(predicateContainsHqRevealed);
  }
  return false;
}

export function getProvinceAstVpThreshold(ast: VictoryConditionAstDef): number {
  return ast.endOfGameScoring?.deadlineScoreThreshold?.minScore ??
    ast.runningTerritorialSchedule?.threshold ?? 0;
}

function territory(planets: readonly VictoryPlanet[], role: Role, w?: PlanetClassWeightsDef) {
  return planets.reduce((sum, x) => x.actualController !== role ? sum : sum + BigInt(
    !w ? 1 : x.isCentralSeat ? w.centralSeat : x.isFirstProvinceCapital ? w.firstProvinceCapital :
    x.isProvincialCapital ? w.otherCapital : x.isStarFaringHomeworld ? w.starFaringHomeworld : w.standardPlanet), 0n);
}

function scoreScheduleEntry(
  s: VictorySnapshot,
  ast: VictoryConditionAstDef,
  entry: NonNullable<VictoryConditionAstDef["endOfGameScoring"]>["schedules"][number],
): bigint {
  const { subject, scoringRole, metric } = entry;
  const planets = subject.kind === "named_planet_ids"
    ? s.planets.filter(x => subject.planetIds.includes(x.planetId)) : s.planets;
  const role = "role" in subject ? subject.role : oppositeRole(scoringRole);
  let count: bigint;
  switch (metric) {
    case "planets_in_control_state":
      count = BigInt(planets.filter(x => entry.controlStates?.includes(x.controlState)).length);
      break;
    case "planets_at_loyalty":
      count = BigInt(planets.filter(x => x.loyalty === entry.loyalty && !entry.excludeControlStates?.includes(x.controlState)).length);
      break;
    case "controlled_planets_weighted":
      count = territory(planets, scoringRole, entry.planetClassWeights ?? ast.runningTerritorialSchedule?.weights);
      break;
    case "named_planet_subset_controlled": count = territory(planets, scoringRole); break;
    case "rebellions_active": count = BigInt(planets.filter(x => x.controlState === "rebellion").length); break;
    case "political_loyalty_delta":
      count = planets.reduce((sum, x) => x.loyalty === null || x.initialLoyalty === undefined ? sum :
        sum + BigInt(x.loyalty - x.initialLoyalty) * (scoringRole === "insurgent" ? -1n : 1n), 0n);
      break;
    case "operatives_captured": count = BigInt(s.operatives.filter(o => o.role === role && o.lane === "prisoner").length); break;
    case "operatives_eliminated":
      count = BigInt(s.operatives.filter(o => o.role === role && o.lane === "eliminated").length) +
        BigInt(s.retiredSubstituteCountByRole?.[role] ?? 0);
      break;
    case "intel_mission_vp_capped":
      count = BigInt(s.intelMissionVpByRole?.["role" in subject ? subject.role : scoringRole] ?? 0);
      break;
    case "hq_revealed_status":
      if (s.hq?.mode === "relocatable_extension") {
        throw new RangeError("hq_revealed_status scoring metric is forbidden under relocatable_extension");
      }
      count = evaluateProvincePredicate(s, { kind: "hq_revealed" }) ? 1n : 0n;
      break;
    default: return assertNever(metric);
  }
  const raw = count * BigInt(entry.weight);
  const cap = entry.cap === undefined ? undefined : BigInt(entry.cap);
  return cap === undefined ? raw : raw < -cap ? -cap : raw > cap ? cap : raw;
}

export function scoreVictoryConditionAst(s: VictorySnapshot, ast: VictoryConditionAstDef) {
  const scores = { insurgent: 0n, hegemony: 0n };
  for (const entry of ast.endOfGameScoring?.schedules ?? []) {
    scores[entry.scoringRole] += scoreScheduleEntry(s, ast, entry);
  }
  return scores;
}

export function scoreVictoryConditionAstContributions(
  s: VictorySnapshot,
  ast: VictoryConditionAstDef,
): { readonly worlds: number; readonly captives: number; readonly losses: number; readonly intelligence: number } {
  let worlds = 0n;
  let captives = 0n;
  let losses = 0n;
  let intelligence = 0n;
  for (const entry of ast.endOfGameScoring?.schedules ?? []) {
    if (entry.scoringRole !== "insurgent") continue;
    const delta = scoreScheduleEntry(s, ast, entry);
    if (entry.metric === "operatives_captured") captives += delta;
    else if (entry.metric === "operatives_eliminated") losses += delta;
    else if (entry.metric === "intel_mission_vp_capped") intelligence += delta;
    else worlds += delta;
  }
  return {
    worlds: Number(worlds),
    captives: Number(captives),
    losses: Number(losses),
    intelligence: Number(intelligence),
  };
}

function assertNever(metric: never): never {
  throw new RangeError("Unknown scoring metric " + metric);
}

export function evaluateVictoryConditionAst(state: VictorySnapshot, context: VictoryConditionAstDef, window: Window) {
  const { clock } = state;
  const scores = scoreVictoryConditionAst(state, context);
  const terminal = (winner: Role, winningPredicateId: string) => ({
    winner, winningPredicateId, reason: winningPredicateId,
    finalVp: { insurgent: Number(scores.insurgent), hegemony: Number(scores.hegemony) },
    endedAtPhase: clock.phase, endedAtTurn: clock.gameTurn, endedAtTurnSlot: clock.turnSlot,
    endedAtActiveTurnRole: clock.activeRole,
  });
  const running = context.runningTerritorialSchedule;
  const end = context.endOfGameScoring;
  for (const id of context.terminalPrecedence) {
    const predicate = context.instantPredicates.find(x => x.id === id);
    if (predicate) {
      const windowAllowed =
        window === "immediate"
          ? predicate.evaluationWindow === "immediate" && !predicateContainsHqRevealed(predicate.condition)
          : window === "end_of_hegemony_player_turn"
            ? predicate.evaluationWindow !== "end_of_game_turn"
            : true;
      if (windowAllowed && evaluateProvincePredicate(state, predicate.condition)) {
        return terminal(predicate.winner, id);
      }
    }
    if (window === "immediate") continue;
    if (running?.id === id && territory(state.planets, running.role, running.weights) >= BigInt(running.threshold)) {
      return terminal(running.role, id);
    }
    if (end?.id === id && clock.gameTurn >= end.turnDeadline) {
      const threshold = end.deadlineScoreThreshold;
      if (threshold) return terminal(scores[threshold.role] >= BigInt(threshold.minScore)
        ? threshold.role : oppositeRole(threshold.role), id);
      return terminal(scores.insurgent === scores.hegemony ? end.tieBreaker :
        scores.insurgent > scores.hegemony ? "insurgent" : "hegemony", id);
    }
  }
  return null;
}
