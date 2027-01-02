import { getBaseStat, getEffectiveOperativeStat } from "../../core/operative-stats.js";
import type { ObservedOperative } from "../../core/projection/types.js";
import type { MissionCode } from "../../core/ids.js";
import { resolveCharacterDef } from "../../core/character-resolve.js";
import { evaluateObservedCondition, explainMissionEligibility } from "../../rules/queries/index.js";
import { provinceStacks } from "./deployment.js";
import { previewMissionSummary, hypergeometricAtLeastK as exactHits, resolveEffectiveMissionMinLetters } from "../../rules/queries/index.js";
import type { Fraction, RulesQuerySet } from "../../rules/queries/types.js";
import type {
  BonusDrawFormula,
  Condition,
  Effect,
  MissionDef,
  StatKey,
} from "../../core/campaign.js";
import type { ActionDeckSection, LoyaltyLevel } from "../../core/ids.js";
import type { ObservedState, PublicCatalog } from "../../core/client.js";
import { formatFraction, formatLoyaltyLevel } from "./odds-card.js";

export interface MissionTierRow {
  readonly count: number;
  readonly summary: string;
}

export interface MissionDossierModel {
  readonly effectiveMinLetters: number;
  readonly drawMode: "dice_table" | "action_deck";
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
  observed?: ObservedState,
): MissionDossierModel {
  const planet = catalog.systems.flatMap(s => s.planets).find(p => p.environs.some(e => e.id === environId));
  const envDef = planet?.environs.find(e => e.id === environId);
  const loyalty = observed ? observed.planets?.find(p => p.id === planet?.id)?.loyalty :
    planet && catalog.initialLoyaltyByPlanet?.[planet.id];
  const effectiveMinLetters = resolveEffectiveMissionMinLetters(mission, (loyalty ?? null) as LoyaltyLevel | null);
  const actionSection = envDef?.actionSection ?? null;
  const { cards, drawMode, complete } = missionRows(catalog);
  const deckMatchCount = complete && actionSection
    ? cards.filter(c => c[actionSection].letters.includes(mission.code)).length : null;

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
  if (mission.multiLetterBehavior === "bank_or_continue" && mission.maxLetters > effectiveMinLetters) {
    consequences.push(
      `Multi-letter: May bank at ${effectiveMinLetters}×${mission.code} or keep drawing up to ${mission.maxLetters}×${mission.code} (risking later events aborting the mission).`,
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
    effectiveMinLetters,
    drawMode,
    deckMatchCount,
    deckTotal: cards.length,
    actionSection,
    tiers,
    requirements,
    consequences,
    campEligible: mission.allowedForCamp,
  };
}

export function observedMissionMember(catalog: PublicCatalog, op: ObservedOperative, missionCode?: MissionCode) {
  const def = resolveCharacterDef(catalog, op);
  if (!def) return {};
  const keys = Object.keys(STAT_SHORT) as StatKey[];
  const stats = Object.fromEntries(keys.map(k => [k, getBaseStat(def, k)]));
  const effectiveStats = Object.fromEntries(keys.map(k => [k, getEffectiveOperativeStat({
    wounds: op.wounds, activeModifiers: op.statModifiers ?? [],
  }, def, k, missionCode ? { missionCode } : {})]));
  return { stats, effectiveStats, tags: def.tags ?? [] };
}

export function formatMissionOptionSummary(
  mission: MissionDef,
  catalog: PublicCatalog,
  environId?: string | null,
  observed?: ObservedState,
): string {
  const dossier = buildMissionDossier(mission, catalog, environId, observed);
  const parts: string[] = [];
  if (observed && environId) {
    const planet = observed.planets?.find(p => p.environs.some(e => e.id === environId));
    if (!planet || (mission.code === "E" && planet.loyalty === null)) return "Unknown";
    const forecast = forecastDestinationMissions(observed, catalog, environId, [], { allowLocationOnly: true });
    if (forecast?.unknown.some(row => row.code === mission.code)) return "Unknown";
  }
  const tiers = dossier.tiers.filter(t => t.count >= dossier.effectiveMinLetters);
  if (tiers.length > 0) {
    parts.push(tiers.map((t) => `${t.count}×${dossier.code}: ${t.summary}`).join(" | "));
  }
  parts.push(`Bonus: ${dossier.bonusSummary}`);
  if (dossier.deckMatchCount !== null) {
    parts.push(`${dossier.deckMatchCount}/${dossier.deckTotal} ${dossier.drawMode === "dice_table" ? "dice rows" : "cards"} here`);
  } else if (environId) parts.push("Unknown");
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
  readonly drawMode: MissionDossierModel["drawMode"];
  readonly exactFraction: Fraction;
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
  readonly unknown: readonly { readonly code: string; readonly name: string; readonly reason: "Unknown";
    readonly hitChancePct: null; readonly drawMode: MissionDossierModel["drawMode"] }[];
}

function missionRows(catalog: PublicCatalog) {
  const flags = catalog.ruleset.variantFlags;
  const dice = flags.actionResolutionMode === "dice_table" || flags.diceBasedMissionResolution === true;
  const cards = [...catalog.actionCards ?? [], ...(dice ? catalog.expandedDiceRows ?? [] : [])];
  return { cards, drawMode: dice ? "dice_table" as const : "action_deck" as const,
    complete: dice ? cards.length === 36 : cards.length > 0 };
}

// Compatibility percentage API. All distribution arithmetic belongs to the query layer.
export function hypergeometricAtLeastK(total: number, hits: number, draws: number, k: number): number {
  if (k <= 0) return 100;
  if (total <= 0 || hits <= 0 || draws <= 0) return 0;
  return formatFraction(exactHits(total, hits, Math.min(draws, total), k)).percentage;
}

type Composition = NonNullable<Parameters<RulesQuerySet["previewMissionSummary"]>[2]["deckComposition"]>;

export function forecastDestinationMissions(
  observed: ObservedState,
  catalog: PublicCatalog,
  environId: string,
  movingOperativeIds: readonly string[],
  options?: { readonly allowLocationOnly?: boolean; readonly deckCompositionByCode?: Readonly<Record<string, Composition>> },
): DestinationMissionForecast | null {
  const planetDef = catalog.systems
    .flatMap((s) => s.planets)
    .find((p) => p.environs.some((e) => e.id === environId));
  const envDef = planetDef?.environs.find((e) => e.id === environId);
  const planetObs = observed.planets?.find((p) => p.id === planetDef?.id);
  const envObs = planetObs?.environs.find((e) => e.id === environId);
  if (!planetDef || !envDef || !planetObs || !envObs) return null;

  const role = observed.viewerRole;
  const allOps = [...(observed.planets ?? []).flatMap(p => p.environs.flatMap(e => e.operatives)),
    ...provinceStacks(observed).flatMap(a => a.stack.operatives)];
  const memberIds = [...new Set([...movingOperativeIds, ...envObs.operatives
    .filter(o => o.role === role && o.lane === "mission_stack" && !o.disabledThisPhase).map(o => o.id)])];
  const crew = memberIds.map(id => {
    const op = allOps.find(o => o.id === id && o.role === role);
    if (op || catalog.ruleset.tier !== "star_system" || observed.phase !== "setup") return op;
    // Before placement the selected starting roster is the only source of crew information.
    if (resolveCharacterDef(catalog, { id })?.role !== role) return undefined;
    return { id, role, environId, lane: "mission_stack" as const, wounds: 0, detected: false,
      actedThisTurn: false, disabledThisPhase: false, ownedPossessionIds: null,
      possessionCount: null, transportId: null, guardedById: null };
  });
  const locationOnly = !memberIds.length && options?.allowLocationOnly === true;
  const isCamp = !locationOnly && !memberIds.length && role === "insurgent" && envObs.hasInsurgentCamp;
  const destination = { ...envObs, operatives: [...envObs.operatives.filter(o => !memberIds.includes(o.id)),
    ...crew.flatMap(o => o ? [{ ...o, environId, lane: "mission_stack" as const }] : [])] };
  const view = { ...observed, ...(observed.turnContext && {
    turnContext: { ...observed.turnContext, activeTurnRole: role },
  }), planets: (observed.planets ?? []).map(p => ({ ...p,
    environs: p.environs.map(e => e.id === environId ? destination :
      { ...e, operatives: e.operatives.filter(o => !memberIds.includes(o.id)) }) })) };
  const { cards, drawMode, complete } = missionRows(catalog);
  const deckTotal = cards.length;
  const baseDraws = envDef.size;
  const eligible: DestinationMissionEntry[] = [];
  const blocked: DestinationMissionEntry[] = [];
  const unknown: Array<DestinationMissionForecast["unknown"][number]> = [];

  for (const mission of catalog.missions) {
    if (mission.role !== role || !mission.availableTiers.includes(catalog.ruleset.tier) ||
        (catalog.ruleset.tier === "province" && (mission.code === "H" || mission.code === "Q")) ||
        (mission.locationScope ?? "environ") !== "environ") continue;
    const candidate = { role, environId, memberIds, missionCode: mission.code, isCamp };
    const conditions = mission.assignPrerequisites.map(c => evaluateObservedCondition(c, {
      ...candidate, ...planetObs, location: { kind: "environ", environId },
      environType: envDef.environType, coupRating: envDef.coupRating ?? null,
      friendlyCamp: envObs.hasInsurgentCamp, enemyMilitary: envObs.military.some(m => m.role !== role),
      ...(crew.length && { members: crew.map(o => o ? observedMissionMember(catalog, o, mission.code) : {}) }),
      detectedEnemy: {
        environ: envObs.operatives.some(o => o.role !== role && o.detected),
        planet: planetObs.environs.some(e => e.operatives.some(o => o.role !== role && o.detected)),
      },
      friendlyPrisoner: {
        environ: envObs.operatives.some(o => o.role === role && o.lane === "prisoner"),
        planet: planetObs.environs.some(e => e.operatives.some(o => o.role === role && o.lane === "prisoner")),
      },
    }));
    const eligibility = explainMissionEligibility(view, catalog, candidate);
    const deckComposition = options?.deckCompositionByCode?.[mission.code];
    const deckMatches = cards.filter(c => c[envDef.actionSection].letters.includes(mission.code)).length;
    const deck = observed.deckSummary;
    const fullDeck = { drawPileSize: deckTotal, drawPileHits: deckMatches, discardPileSize: 0, discardPileHits: 0 };

    const incomplete = drawMode === "action_deck" && !deckComposition && deck &&
      (deck.resolvingCount || deck.reservedBonusCount || deck.drawPileCount + deck.discardPileCount !== deckTotal || (deck.drawPileCount && deck.discardPileCount));
    const preview = incomplete ? null : previewMissionSummary(view, catalog, {
      ...candidate, expandedDiceRows: catalog.expandedDiceRows ?? [],
      ...(drawMode === "action_deck" && complete && { deckComposition: deckComposition ?? fullDeck }),
    });
    const fraction = preview?.kind === "exact" ? preview.value.exactFraction : undefined;
    if (eligibility.kind !== "exact" || !complete || incomplete || !fraction || preview?.kind !== "exact" ||
        (mission.code === "E" && planetObs.loyalty === null) ||
        crew.some(o => !o || !resolveCharacterDef(catalog, o)) ||
        conditions.some(c => c !== true && c !== false)) {
      unknown.push({ code: mission.code, name: mission.name, reason: "Unknown", hitChancePct: null, drawMode });
      continue;
    }
    const reasons = locationOnly || isCamp ? [] : [...eligibility.value.reasons];
    if ((locationOnly || isCamp) && envObs.missionGroups.some(g => g.role === role && g.missionCode === mission.code && !g.aborted)) reasons.push("Already assigned here.");
    if (isCamp && !mission.allowedForCamp) reasons.push("Requires an operative.");
    mission.assignPrerequisites.forEach((c, i) => {
      if (conditions[i] === false) reasons.push(formatCondition(c));
    });
    const isEligible = !reasons.length;
    const blockedReason = isEligible ? null : reasons.join(" ");
    const bonusDraws = preview.value.bonusDraws;
    const totalDraws = baseDraws + bonusDraws;
    const hitChancePct = formatFraction(fraction).percentage;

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
      drawMode,
      exactFraction: fraction,
      minLetters: resolveEffectiveMissionMinLetters(mission, planetObs.loyalty),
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
    crewCount: memberIds.length,
    unknown,
    locationOnly,
    eligible,
    blocked,
  };
}

