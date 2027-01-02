import { computeTransportEvasion } from "../../rules/queries/tables/detection.js";
import type {
  BonusDrawFormula,
  CharacterDef,
  Condition,
  Effect,
  MissionDef,
  StatKey,
} from "../../core/campaign.js";
import type { ActionDeckSection, LoyaltyLevel, Role } from "../../core/ids.js";
import type { ObservedState, PublicCatalog } from "../../core/client.js";
import type { ObservedEnviron, ObservedPlanet } from "../../core/projection/types.js";
import { formatLoyaltyLevel } from "./odds-card.js";

export interface MissionTierRow {
  readonly count: number;
  readonly summary: string;
}

export interface MissionDossierModel {
  readonly code: string;
  readonly name: string;
  readonly description: string | null;
  readonly tacticalHint: string | null;
  readonly bonusSummary: string;
  readonly keyStats: readonly StatKey[];
  readonly deckMatchCount: number | null;
  readonly deckTotal: number;
  readonly actionSection: ActionDeckSection | null;
  readonly tiers: readonly MissionTierRow[];
  readonly requirements: readonly string[];
  readonly consequences: readonly string[];
  readonly campEligible: boolean;
}

const STAT_SHORT: Readonly<Record<StatKey, string>> = {
  combat: "CMB",
  endurance: "END",
  intelligence: "INT",
  leadership: "LDR",
  diplomacy: "DIP",
  navigation: "NAV",
  hiding: "Hiding",
  search: "Search",
  evasion: "Evasion",
  mission_bonus_draws: "Bonus Draws",
  military_combat_shift: "Mil. Combat",
  character_combat_shift: "Op. Combat",
  wound_reduction: "Wound Reduction",
};

const STAT_FULL: Readonly<Record<StatKey, string>> = {
  combat: "Combat",
  endurance: "Endurance",
  intelligence: "Intelligence",
  leadership: "Leadership",
  diplomacy: "Diplomacy",
  navigation: "Navigation",
  hiding: "Hiding",
  search: "Search",
  evasion: "Evasion",
  mission_bonus_draws: "Bonus Draws",
  military_combat_shift: "Military Combat",
  character_combat_shift: "Operative Combat",
  wound_reduction: "Wound Reduction",
};

export function formatMissionEffects(effects: readonly Effect[]): string {
  return effects
    .map((effect): string => {
      switch (effect.kind) {
        case "shift_loyalty": {
          const toward = {
            toward_actor: "your side",
            toward_opponent: "the enemy",
            toward_insurgent: "Insurgents",
            toward_hegemony: "Hegemony",
          }[effect.direction];
          return (
            `Shift loyalty ${effect.delta} toward ${toward}` +
            (effect.placeCoupMarker ? " + Coup marker" : "")
          );
        }
        case "set_loyalty":
          return `Set loyalty to ${formatLoyaltyLevel(effect.level)}`;
        case "choose_one":
          return effect.options.map((o) => formatMissionEffects(o.effects)).filter(Boolean).join(" OR ");
        case "set_pdb_status":
          return effect.status === "down" ? "Disable enemy defense base" : "Restore defense base";
        case "modify_pdb_level":
          return `Defense base level ${effect.delta > 0 ? "+" : ""}${effect.delta}`;
        case "eliminate_enemy_units":
          return `Eliminate up to ${effect.maxUnits} ${
            effect.staticMilitiaOnly ? "static militia" : effect.maxUnits === 1 ? "enemy unit" : "enemy units"
          }`;
        case "start_rebellion":
          return "Start a Rebellion (spawns rebel forces)";
        case "stop_rebellion":
          return "Stop the Rebellion";
        case "reveal_enemy_military":
          return `Reveal enemy military (${effect.scope}) this turn`;
        case "record_popular_surge":
          return "Trigger a Popular Surge";
        case "detect_operatives":
          return effect.scope.startsWith("enemy")
            ? `Detect enemy operatives (${effect.scope === "enemy_on_planet" ? "planet" : "environ"})`
            : "Expose operatives";
        case "set_intel_objective":
          return "Secure Intelligence Objective (+VP)";
        case "free_prisoners":
          return `Free up to ${effect.maxCount} friendly prisoner${effect.maxCount === 1 ? "" : "s"}`;
        case "kill_operatives":
          if (effect.scope === "designated_target") return "Eliminate designated target operative";
          return effect.count === "all"
            ? "Eliminate entire mission team"
            : `Eliminate ${effect.count} mission operative${effect.count === 1 ? "" : "s"}`;
        case "wound_operative":
          return `Deal ${effect.wounds} wound${effect.wounds === 1 ? "" : "s"}`;
        case "heal_operatives":
          return effect.amount === "all" ? "Heal all wounds" : `Heal ${effect.amount} wound${effect.amount === 1 ? "" : "s"}`;
        case "capture_mission_group":
          return effect.requireEnemyPresenceInEnviron
            ? "Capture mission team (if enemy present)"
            : "Capture mission team";
        case "disable_enemy_operative":
          return "Disable a detected enemy operative this phase";
        case "establish_camp":
          return "Establish an Insurgent Camp (usable next turn)";
        case "subvert_enemy_units": {
          const removed = effect.removeOptions
            .map((r) => `${r.count} ${r.unitCategory}`)
            .join(" / ");
          const spawned =
            effect.spawnUnitCategory === "insurgent_mobile" ? "mobile insurgent unit" : "insurgent garrison";
          return `Replace ${removed} with ${spawned}`;
        }
        case "recruit_operative":
          return `Recruit ${effect.count} reserve operative${effect.count === 1 ? "" : "s"}`;
        case "acquire_possession":
          return `Draw ${effect.count} possession${effect.count === 1 ? "" : "s"}`;
        case "lose_possession":
          return `Lose ${effect.count} possession${effect.count === 1 ? "" : "s"}`;
        case "claim_transport":
          return "Claim an available transport";
        case "damage_transport":
          return effect.severity === "destroyed" ? "Destroy mission transport" : "Damage mission transport";
        case "abort_mission":
          return effect.targetMissionCodes === "all_in_group"
            ? "Abort active missions"
            : `Abort ${effect.targetMissionCodes.join("/")}`;
        case "roll_table":
          return effect.rows
            .map((row) => {
              const range = row.from === row.to ? `${row.from}` : `${row.from}–${row.to}`;
              const text = row.effects.length > 0 ? formatMissionEffects(row.effects) : "No penalty";
              return `${range}: ${text}`;
            })
            .join(" · ");
        case "conditional":
          return formatMissionEffects(effect.then) || "Conditional effect";
        default:
          return effect.kind.replaceAll("_", " ");
      }
    })
    .filter(Boolean)
    .join(" · ");
}

function formatControlStates(states: readonly string[]): string {
  const labels: Record<string, string> = {
    hegemony_controlled: "Hegemony control",
    rebellion_stopped: "Rebellion Stopped",
    rebellion: "Rebellion",
    insurgent_controlled: "Insurgent control",
  };
  return states.map((s) => labels[s] ?? s.replaceAll("_", " ")).join(" or ");
}

export function formatCondition(cond: Condition): string {
  switch (cond.kind) {
    case "planet_control_state":
      return `Planet in ${formatControlStates(cond.states)}`;
    case "planet_controlled_by":
      if (cond.controller === "actor") return "Planet you control";
      if (cond.controller === "opponent") return "Enemy-controlled planet";
      if (cond.controller === "none") return "Uncontrolled planet";
      return `${cond.controller === "insurgent" ? "Insurgent" : "Hegemony"}-controlled planet`;
    case "planet_loyalty_in":
      return `Loyalty ${cond.levels.map((l) => formatLoyaltyLevel(l)).join(" or ")}`;
    case "has_coup_rating":
      return cond.expected ? "Environ has a Coup rating" : "Environ has no Coup rating";
    case "has_coup_marker":
      return cond.expected ? "Planet has a Coup marker" : "No prior Coup marker on planet";
    case "friendly_camp_in_environ":
      return cond.expected ? "Friendly camp here" : "No friendly camp here yet";
    case "enemy_present_in_environ":
      return cond.unitKind === "military"
        ? "Enemy military unit here"
        : cond.unitKind === "operative"
          ? "Enemy operative here"
          : "Enemy presence here";
    case "detected_enemy_operative_present":
      return `Detected enemy operative (${cond.scope === "planet" ? "on planet" : "here"})`;
    case "enemy_leader_with_military":
      return "Enemy leader with military here";
    case "base_state": {
      const side = cond.owner === "opponent" ? "Enemy" : "Friendly";
      const lvl = cond.minLevel ? ` L${cond.minLevel}+` : "";
      return `${side} defense base${lvl} ${cond.status.toUpperCase()}`;
    }
    case "sovereign_eligible": return "An eligible sovereign at home";
    case "friendly_prisoner_in_orbit": return "A friendly prisoner in orbit";
    case "friendly_prisoner_present":
      return `Friendly prisoner ${cond.scope === "planet" ? "on planet" : "here"}`;
    case "enemy_prisoner_present":
      return `Enemy prisoner ${cond.scope === "planet" ? "on planet" : "here"}`;
    case "pool_nonempty":
      return "Reserve operatives available";
    case "active_operatives_lte_starting_count":
      return "Active operatives at or below starting count";
    case "possession_deck_nonempty":
      return "Possession deck has cards";
    case "co_assigned_mission_can_reach_loyalty":
      return `Co-assigned ${cond.codes.join("/")} mission can reach ${formatLoyaltyLevel(cond.level)}`;
    case "actor_min_stat":
    case "group_any_min_stat":
      return `Team member with ${STAT_SHORT[cond.stat]} ≥ ${cond.min}`;
    case "environ_type_in":
      return `Terrain: ${cond.types.join(" / ")}`;
    case "actor_kind":
      return cond.is === "camp" ? "Camp mission" : "Operative team";
    case "actor_role":
      return "";
    case "not": {
      const inner = formatCondition(cond.condition);
      if (cond.condition.kind === "planet_controlled_by" && cond.condition.controller === "actor") {
        return "Planet not controlled by you";
      }
      return inner ? `Not (${inner})` : "";
    }
    case "all_of":
      return cond.conditions.map(formatCondition).filter(Boolean).join(" AND ");
    case "any_of": {
      const parts = cond.conditions
        .filter((c) => c.kind !== "actor_kind" && c.kind !== "actor_role")
        .map(formatCondition)
        .filter(Boolean);
      return parts.length > 1 ? parts.join(" OR ") : parts[0] ?? "";
    }
    default:
      return "";
  }
}

export function formatBonusFormula(formula: BonusDrawFormula): {
  readonly summary: string;
  readonly keyStats: readonly StatKey[];
} {
  if (!formula.terms.length) {
    return { summary: "No bonus draws (ordinary draws only)", keyStats: [] };
  }
  const keyStats: StatKey[] = [];
  const parts: string[] = [];
  for (const term of formula.terms) {
    switch (term.kind) {
      case "constant":
        if (term.value !== 0) parts.push(`${term.value > 0 ? "+" : ""}${term.value}`);
        break;
      case "max_group_stat":
        if (!keyStats.includes(term.stat)) keyStats.push(term.stat);
        parts.push(
          term.coefficient === 1
            ? `Highest ${STAT_FULL[term.stat]} (${STAT_SHORT[term.stat]})`
            : `${term.coefficient}× Highest ${STAT_SHORT[term.stat]}`,
        );
        break;
      case "evasion_plus_transport_offense":
        parts.push("Evasion + transport offense");
        break;
      case "extra_operatives":
        parts.push(
          term.coefficient === 1
            ? "+1 per extra operative"
            : `${term.coefficient > 0 ? "+" : ""}${term.coefficient} per extra operative`,
        );
        break;
      case "actor_relative_loyalty":
        parts.push("Planet loyalty modifier");
        break;
      case "environ_coup_rating":
        parts.push(term.coefficient > 0 ? "+ Environ Coup rating" : "− Environ Coup rating");
        break;
    }
  }
  return {
    summary: parts.length ? parts.join(" · ") : "No bonus draws",
    keyStats,
  };
}

function extractRequiredStats(conditions: readonly Condition[]): StatKey[] {
  const stats: StatKey[] = [];
  const visit = (c: Condition) => {
    if (c.kind === "actor_min_stat" || c.kind === "group_any_min_stat") {
      if (!stats.includes(c.stat)) stats.push(c.stat);
    } else if (c.kind === "all_of" || c.kind === "any_of") {
      c.conditions.forEach(visit);
    } else if (c.kind === "not") {
      visit(c.condition);
    }
  };
  conditions.forEach(visit);
  return stats;
}

function collectEffectKinds(effects: readonly Effect[], out = new Set<string>()): Set<string> {
  for (const e of effects) {
    out.add(e.kind);
    if (e.kind === "choose_one") {
      for (const opt of e.options) collectEffectKinds(opt.effects, out);
    } else if (e.kind === "conditional") {
      collectEffectKinds(e.then, out);
      if (e.else) collectEffectKinds(e.else, out);
    } else if (e.kind === "roll_table") {
      for (const row of e.rows) collectEffectKinds(row.effects, out);
    }
  }
  return out;
}

function hasCoupMarkerEffect(effects: readonly Effect[]): boolean {
  return effects.some(
    (e) =>
      (e.kind === "shift_loyalty" && e.placeCoupMarker === true) ||
      (e.kind === "choose_one" && e.options.some((o) => hasCoupMarkerEffect(o.effects))),
  );
}

export function buildMissionDossier(
  mission: MissionDef,
  catalog: PublicCatalog,
  environId?: string | null,
): MissionDossierModel {
  const envDef = environId
    ? catalog.systems.flatMap((s) => s.planets).flatMap((p) => p.environs).find((e) => e.id === environId)
    : undefined;
  const actionSection = envDef?.actionSection ?? null;
  const cards = catalog.actionCards ?? [];
  const deckMatchCount =
    actionSection !== null && cards.length > 0
      ? cards.filter((c) => c[actionSection].letters.includes(mission.code)).length
      : null;

  const { summary: bonusSummary, keyStats: bonusStats } = formatBonusFormula(mission.bonusDrawFormula);
  const reqStats = extractRequiredStats(mission.assignPrerequisites);
  const keyStats = [...new Set<StatKey>([...bonusStats, ...reqStats])];

  const tiers: MissionTierRow[] = Object.entries(mission.outcomesByLetterCount)
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([count, effs]) => ({
      count: Number(count),
      summary: formatMissionEffects(effs) || "Complete mission",
    }));

  const requirements: string[] = [];
  for (const cond of mission.assignPrerequisites) {
    const text = formatCondition(cond);
    if (text && !requirements.includes(text)) requirements.push(text);
  }
  for (const cond of mission.completionPrerequisites ?? []) {
    const text = formatCondition(cond);
    const prefixed = `To complete: ${text}`;
    if (text && !requirements.includes(text) && !requirements.includes(prefixed)) {
      requirements.push(prefixed);
    }
  }

  const allOutcomeEffects = Object.values(mission.outcomesByLetterCount).flat();
  const effectKinds = collectEffectKinds(allOutcomeEffects);
  const consequences: string[] = [];

  if (mission.onFailureEffects && mission.onFailureEffects.length > 0) {
    consequences.push(`If mission fails (d6): ${formatMissionEffects(mission.onFailureEffects)}`);
  }
  if (mission.onAbortEffects && mission.onAbortEffects.length > 0) {
    consequences.push(`If aborted: ${formatMissionEffects(mission.onAbortEffects)}`);
  }
  if (effectKinds.has("establish_camp")) {
    const sweepSp = envDef ? `${envDef.size + 3} SP (Size ${envDef.size} + 3)` : "Environ Size + 3 SP";
    consequences.push(
      `Camp lifecycle: Usable starting next turn for camp-eligible missions without an operative. Removed if planet loyalty drops to Dissent (−1) or Unrest (−2), if Rebellion starts, or if enemy military sweeps here revealing ≥ ${sweepSp}.`,
    );
  }
  if (hasCoupMarkerEffect(allOutcomeEffects)) {
    consequences.push("Places a permanent Coup marker on this planet (only one Coup can succeed per planet).");
  }
  if (effectKinds.has("start_rebellion")) {
    consequences.push(
      "R letters only count once planet loyalty reaches Unrest (−2). Resolve Diplomacy or Coup first if loyalty is higher.",
    );
  }
  if (mission.multiLetterBehavior === "bank_or_continue" && mission.maxLetters > mission.minLetters) {
    consequences.push(
      `Multi-letter: May bank at ${mission.minLetters}×${mission.code} or keep drawing up to ${mission.maxLetters}×${mission.code} (risking later card events aborting the mission).`,
    );
  }
  if (mission.triggersRebellionOnAttempt) {
    consequences.push("Attempting this mission can trigger a Rebellion.");
  }
  if (mission.triggersRebellionOnAbort) {
    consequences.push("Aborting this mission can trigger a Rebellion.");
  }

  return {
    code: mission.code,
    name: mission.name,
    description: mission.description ?? null,
    tacticalHint: mission.tacticalHint ?? null,
    bonusSummary,
    keyStats,
    deckMatchCount,
    deckTotal: cards.length,
    actionSection,
    tiers,
    requirements,
    consequences,
    campEligible: mission.allowedForCamp,
  };
}

export function formatMissionOptionSummary(
  mission: MissionDef,
  catalog: PublicCatalog,
  environId?: string | null,
): string {
  const dossier = buildMissionDossier(mission, catalog, environId);
  const parts: string[] = [];
  if (dossier.tiers.length > 0) {
    parts.push(dossier.tiers.map((t) => `${t.count}×${dossier.code}: ${t.summary}`).join(" | "));
  }
  parts.push(`Bonus: ${dossier.bonusSummary}`);
  if (dossier.deckMatchCount !== null) {
    parts.push(`${dossier.deckMatchCount}/${dossier.deckTotal} cards here`);
  }
  if (mission.onFailureEffects && mission.onFailureEffects.length > 0) {
    parts.push("⚠ Failure risk");
  }
  if (dossier.consequences.some((c) => c.startsWith("Camp lifecycle:"))) {
    parts.push("Removed at Dissent/Unrest or sweep");
  }
  return parts.join(" · ");
}

// --- Destination Mission Likelihood Forecast (for Movement planning) ---

export interface DestinationMissionEntry {
  readonly code: string;
  readonly name: string;
  readonly eligible: boolean;
  readonly blockedReason: string | null;
  readonly minLetters: number;
  readonly baseDraws: number;
  readonly bonusDraws: number;
  readonly totalDraws: number;
  readonly deckMatches: number;
  readonly deckTotal: number;
  readonly hitChancePct: number;
  readonly note: string | null;
}

export interface DestinationMissionForecast {
  readonly environId: string;
  readonly environName: string;
  readonly planetName: string;
  readonly actionSection: ActionDeckSection;
  readonly baseDraws: number;
  readonly crewCount: number;
  readonly locationOnly: boolean;
  readonly eligible: readonly DestinationMissionEntry[];
  readonly blocked: readonly DestinationMissionEntry[];
}

function chooseN(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  if (k === 0 || k === n) return 1;
  const r = Math.min(k, n - k);
  let res = 1;
  for (let i = 1; i <= r; i++) {
    res = (res * (n - r + i)) / i;
  }
  return res;
}

export function hypergeometricAtLeastK(
  deckSize: number,
  matchingCards: number,
  draws: number,
  minHits: number,
): number {
  if (minHits <= 0) return 100;
  if (deckSize <= 0 || matchingCards < minHits || draws < minHits) return 0;
  const d = Math.min(draws, deckSize);
  const totalComb = chooseN(deckSize, d);
  if (totalComb <= 0) return 0;
  let probLess = 0;
  for (let h = 0; h < minHits; h++) {
    probLess += (chooseN(matchingCards, h) * chooseN(deckSize - matchingCards, d - h)) / totalComb;
  }
  return Math.max(0, Math.min(100, Math.round((1 - probLess) * 100)));
}

function evaluateFormulaLocally(
  formula: BonusDrawFormula,
  role: Role,
  ops: readonly { readonly def: CharacterDef; readonly wounds: number }[],
  loyalty: LoyaltyLevel,
  coupRating: number | null,
  evasion = 0,
  transportOffense = 0,
): number {
  if (ops.length === 0) return 0;
  let total = 0;
  for (const term of formula.terms) {
    switch (term.kind) {
      case "constant":
        total += term.value;
        break;
      case "max_group_stat": {
        const best = Math.max(
          0,
          ...ops.map(({ def, wounds }) => {
            switch (term.stat) {
              case "combat":
                return Math.max(0, def.combat - wounds);
              case "endurance":
                return def.endurance;
              case "intelligence":
                return def.intelligence;
              case "leadership":
                return def.leadership;
              case "diplomacy":
                return def.diplomacy;
              case "navigation":
                return def.navigation;
              default:
                return 0;
            }
          }),
        );
        total += best * term.coefficient;
        break;
      }
      case "evasion_plus_transport_offense":
        total += evasion + transportOffense;
        break;
      case "extra_operatives":
        total += Math.max(0, ops.length - 1) * term.coefficient;
        break;
      case "actor_relative_loyalty":
        total += (role === "hegemony" ? loyalty : -loyalty) * term.coefficient;
        break;
      case "environ_coup_rating":
        total += (coupRating ?? 0) * term.coefficient;
        break;
    }
  }
  return Math.max(0, total);
}

function evalDestinationCondition(
  cond: Condition,
  role: Role,
  planet: ObservedPlanet,
  env: ObservedEnviron,
  envDef: { readonly environType: string; readonly coupRating?: number | null },
  ops: readonly { readonly def: CharacterDef; readonly wounds: number }[],
): { readonly ok: boolean; readonly reason: string | null } {
  const enemyRole: Role = role === "insurgent" ? "hegemony" : "insurgent";
  switch (cond.kind) {
    case "actor_role":
      return { ok: cond.role === role, reason: null };
    case "actor_kind":
      return { ok: cond.is === "operative_group" ? ops.length > 0 : env.hasInsurgentCamp, reason: null };
    case "planet_control_state": {
      const ok = cond.states.includes(planet.controlState);
      return { ok, reason: ok ? null : formatCondition(cond) };
    }
    case "planet_controlled_by": {
      const expected =
        cond.controller === "actor"
          ? role
          : cond.controller === "opponent"
            ? enemyRole
            : cond.controller === "none"
              ? null
              : cond.controller;
      const ok = planet.actualController === expected;
      return { ok, reason: ok ? null : formatCondition(cond) };
    }
    case "planet_loyalty_in": {
      const ok = planet.loyalty !== null && cond.levels.includes(planet.loyalty);
      return { ok, reason: ok ? null : formatCondition(cond) };
    }
    case "has_coup_rating": {
      const has = typeof envDef.coupRating === "number" && envDef.coupRating > 0;
      return { ok: has === cond.expected, reason: has === cond.expected ? null : formatCondition(cond) };
    }
    case "has_coup_marker": {
      const ok = planet.coupMarker === cond.expected;
      return { ok, reason: ok ? null : formatCondition(cond) };
    }
    case "friendly_camp_in_environ": {
      const hasCamp = role === "insurgent" && env.hasInsurgentCamp;
      return { ok: hasCamp === cond.expected, reason: hasCamp === cond.expected ? null : formatCondition(cond) };
    }
    case "enemy_present_in_environ": {
      const hasMil = env.military.some((m) => m.role === enemyRole);
      const hasOp = env.operatives.some(
        (o) => o.role === enemyRole && (o.lane === "mission_stack" || o.lane === "military_stack"),
      );
      const ok = cond.unitKind === "military" ? hasMil : cond.unitKind === "operative" ? hasOp : hasMil || hasOp;
      return { ok, reason: ok ? null : formatCondition(cond) };
    }
    case "detected_enemy_operative_present": {
      const areas = cond.scope === "planet" ? planet.environs : [env];
      const ok = areas.some((a) =>
        a.operatives.some(
          (o) => o.role === enemyRole && o.detected && (o.lane === "mission_stack" || o.lane === "military_stack"),
        ),
      );
      return { ok, reason: ok ? null : formatCondition(cond) };
    }
    case "base_state": {
      const expectedOwner = cond.owner === "actor" ? role : enemyRole;
      const ok =
        planet.actualController === expectedOwner &&
        planet.pdbStatus === cond.status &&
        planet.pdbLevel >= (cond.minLevel ?? 0);
      return { ok, reason: ok ? null : formatCondition(cond) };
    }
    case "sovereign_eligible":
    case "friendly_prisoner_in_orbit":
      return { ok: false, reason: formatCondition(cond) };
    case "friendly_prisoner_present": {
      const areas = cond.scope === "planet" ? planet.environs : [env];
      const ok = areas.some((a) => a.operatives.some((o) => o.role === role && o.lane === "prisoner"));
      return { ok, reason: ok ? null : formatCondition(cond) };
    }
    case "enemy_prisoner_present": {
      const areas = cond.scope === "planet" ? planet.environs : [env];
      const ok = areas.some((a) => a.operatives.some((o) => o.role === enemyRole && o.lane === "prisoner"));
      return { ok, reason: ok ? null : formatCondition(cond) };
    }
    case "environ_type_in": {
      const ok = cond.types.includes(envDef.environType as never);
      return { ok, reason: ok ? null : formatCondition(cond) };
    }
    case "actor_min_stat":
    case "group_any_min_stat": {
      if (ops.length === 0) return { ok: true, reason: null };
      const ok = ops.some(({ def, wounds }) => {
        const val =
          cond.stat === "combat"
            ? Math.max(0, def.combat - wounds)
            : cond.stat === "intelligence"
              ? def.intelligence
              : cond.stat === "diplomacy"
                ? def.diplomacy
                : cond.stat === "leadership"
                  ? def.leadership
                  : cond.stat === "navigation"
                    ? def.navigation
                    : cond.stat === "endurance"
                      ? def.endurance
                      : 0;
        return val >= cond.min;
      });
      return { ok, reason: ok ? null : formatCondition(cond) };
    }
    case "co_assigned_mission_can_reach_loyalty": {
      // Allow Start Rebellion preview when a co-assigned D or C could reach Unrest (-2)
      const loyalty = planet.loyalty ?? 0;
      const canCoup =
        cond.codes.includes("C") &&
        !planet.coupMarker &&
        typeof envDef.coupRating === "number" &&
        envDef.coupRating > 0 &&
        ops.length >= 2 &&
        ops.some((o) => o.def.intelligence >= 2);
      const canDip = cond.codes.includes("D") && ops.length >= 2 && loyalty - 2 <= cond.level;
      const ok = canCoup || canDip;
      return { ok, reason: ok ? null : formatCondition(cond) };
    }
    case "not": {
      const inner = evalDestinationCondition(cond.condition, role, planet, env, envDef, ops);
      return { ok: !inner.ok, reason: !inner.ok ? null : formatCondition(cond) };
    }
    case "all_of": {
      for (const c of cond.conditions) {
        const r = evalDestinationCondition(c, role, planet, env, envDef, ops);
        if (!r.ok) return r;
      }
      return { ok: true, reason: null };
    }
    case "any_of": {
      const reasons: string[] = [];
      for (const c of cond.conditions) {
        const r = evalDestinationCondition(c, role, planet, env, envDef, ops);
        if (r.ok) return { ok: true, reason: null };
        if (r.reason) reasons.push(r.reason);
      }
      return { ok: false, reason: reasons[0] ?? formatCondition(cond) };
    }
    default:
      // Deck / pool conditions cannot be known privately without host state; treat as potentially available.
      return { ok: true, reason: null };
  }
}

export function forecastDestinationMissions(
  observed: ObservedState,
  catalog: PublicCatalog,
  environId: string,
  movingOperativeIds: readonly string[],
  options?: { readonly allowLocationOnly?: boolean },
): DestinationMissionForecast | null {
  const planetDef = catalog.systems
    .flatMap((s) => s.planets)
    .find((p) => p.environs.some((e) => e.id === environId));
  const envDef = planetDef?.environs.find((e) => e.id === environId);
  const planetObs = observed.planets?.find((p) => p.id === planetDef?.id);
  const envObs = planetObs?.environs.find((e) => e.id === environId);
  if (!planetDef || !envDef || !planetObs || !envObs) return null;

  const role = observed.viewerRole;
  const obsById = new Map(
    (observed.planets ?? []).flatMap((p) => p.environs.flatMap((e) => e.operatives)).map((o) => [o.id, o]),
  );

  // Combine moving operatives with friendly mission-ready operatives already at the destination.
  const combinedIds = new Set<string>(movingOperativeIds);
  for (const op of envObs.operatives) {
    if (op.role === role && op.lane === "mission_stack" && !op.disabledThisPhase) {
      combinedIds.add(op.id);
    }
  }
  const crewOps = [...combinedIds]
    .map((id) => {
      const def = catalog.characters.find((c) => c.id === id);
      if (!def) return null;
      return { def, wounds: obsById.get(id)?.wounds ?? 0 };
    })
    .filter((x): x is { def: CharacterDef; wounds: number } => x !== null);

  const cards = catalog.actionCards ?? [];
  const deckTotal = cards.length;
  const baseDraws = envDef.size;
  const loyalty: LoyaltyLevel = planetObs.loyalty ?? 0;

  const roleMissions = catalog.missions.filter(
    (m) => m.role === role && m.availableTiers.includes(catalog.ruleset.tier),
  );

  const eligible: DestinationMissionEntry[] = [];
  const blocked: DestinationMissionEntry[] = [];

  const locationOnly = crewOps.length === 0 && options?.allowLocationOnly === true;

  for (const mission of roleMissions) {
    let isEligible =
      locationOnly ||
      crewOps.length > 0 ||
      (role === "insurgent" && envObs.hasInsurgentCamp && mission.allowedForCamp);
    let blockedReason: string | null = isEligible ? null : "Needs an operative here";

    if (isEligible) {
      for (const cond of mission.assignPrerequisites) {
        const res = evalDestinationCondition(cond, role, planetObs, envObs, envDef, crewOps);
        if (!res.ok) {
          isEligible = false;
          blockedReason = res.reason ?? formatCondition(cond);
          break;
        }
      }
    }

    const deckMatches = cards.filter((c) => c[envDef.actionSection].letters.includes(mission.code)).length;
    const pilot = crewOps.find(({ def }) => def.navigation >= 2 && obsById.get(def.id)?.transportId &&
      !obsById.get(def.id)?.transportDamaged)?.def;
    const transport = pilot && catalog.transports.find(t => t.id === obsById.get(pilot.id)?.transportId);
    const bonusDraws = evaluateFormulaLocally(
      mission.bonusDrawFormula,
      role,
      crewOps,
      loyalty,
      envDef.coupRating ?? null,
      pilot && transport ? computeTransportEvasion(transport.maneuver, pilot.navigation, transport.ignorePilotNavCap) : 0,
      transport?.offense ?? 0,
    );
    const totalDraws = baseDraws + bonusDraws;
    const hitChancePct = hypergeometricAtLeastK(deckTotal, deckMatches, totalDraws, mission.minLetters);

    let note: string | null = null;
    if (mission.code === "R" && role === "insurgent" && planetObs.loyalty !== -2) {
      note = "Needs Unrest (−2) first";
    } else if (mission.onFailureEffects && mission.onFailureEffects.length > 0) {
      note = "Failure risk";
    }

    const entry: DestinationMissionEntry = {
      code: mission.code,
      name: mission.name,
      eligible: isEligible,
      blockedReason,
      minLetters: mission.minLetters,
      baseDraws,
      bonusDraws,
      totalDraws,
      deckMatches,
      deckTotal,
      hitChancePct,
      note,
    };

    if (isEligible) eligible.push(entry);
    else blocked.push(entry);
  }

  eligible.sort((a, b) => b.hitChancePct - a.hitChancePct || a.code.localeCompare(b.code));
  blocked.sort((a, b) => b.hitChancePct - a.hitChancePct || a.code.localeCompare(b.code));

  return {
    environId,
    environName: envDef.name,
    planetName: planetDef.name,
    actionSection: envDef.actionSection,
    baseDraws,
    crewCount: crewOps.length,
    locationOnly,
    eligible,
    blocked,
  };
}

