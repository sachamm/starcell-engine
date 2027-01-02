import { getEffectiveOperativeStat } from "../../core/operative-stats.js";
import type { ActionEventDef, Condition, Effect } from "../../core/campaign.js";
import type { EnvironType, LoyaltyLevel, PlanetControlState } from "../../core/ids.js";
import { isLoyaltyLocked, lookupSquadProfile, resolveEffectiveMissionMinLetters as minimumLetters, shiftLoyaltyValue } from "../queries/tables.js";
import { recomputePlanetsControl } from "./control.js";
import { resolveEffectiveUnitTemplate, selectSubversionSpawnTemplate } from "../../core/unit-resolve.js";
import { computeEnvironStackingUsage } from "../queries/stacking.js";
import { lookupUnitSquadProfile } from "../queries/tables/squad.js";
import { makeDieRollNode, makeUniformDiscreteNode } from "./chance.js";
import type { ChanceSource, ForwardModelEvent, RulesEnvironState, RulesState } from "./types.js";

type Group = RulesEnvironState["missionGroups"][number];
type UnitEffect = NonNullable<NonNullable<RulesState["pendingEffectChoice"]>["unitEffect"]>;

export function accumulateGroupBonusDrawDelta(current: number | undefined, delta: number): number {
  return Math.max(-16, Math.min(16, (current ?? 0) + delta));
}

export function resolveEffectiveMissionMinLetters(state: RulesState, group: Group, minLetters: number): number {
  if (state.tier !== "province" || group.missionCode !== "E") return minLetters;
  const sovereign = state.sovereignDefs?.find(s => s.homeEnvironId === group.environId);
  const neutral = sovereign ? sovereign.sovereignConfig.alignmentEligibility.length === 2
    : state.planets[state.environs[group.environId]!.planetId]?.loyalty === 0;
  return minimumLetters({ code: group.missionCode, minLetters }, neutral ? 0 : null);
}

/** Apply once when removing an unsuccessful group during cleanup. */
export function cleanupProvinceMission<S extends RulesState>(state: S, group: Group, minLetters: number): S {
  if (state.tier !== "province" || group.missionCode !== "E" || group.aborted ||
      group.accumulatedLetters >= resolveEffectiveMissionMinLetters(state, group, minLetters)) return state;
  const planet = state.planets[state.environs[group.environId]!.planetId];
  if (!planet || planet.loyalty === null || isLoyaltyLocked(planet.controlState as PlanetControlState)) return state;
  const loyalty = shiftLoyaltyValue(planet.loyalty as LoyaltyLevel, 1, "toward_opponent", group.role);
  return { ...state, planets: { ...state.planets, [planet.id]: { ...planet, loyalty } } };
}

export function orderedUnitIds(state: RulesState, ids: readonly string[]) {
  const rank = (id: string) => state.units[id]?.creationOrdinal ?? state.units[id]?.creationRank ?? Infinity;
  return [...ids].sort((a, b) => rank(a) - rank(b));
}

export function orderedOperatives(state: RulesState, ops: RulesEnvironState["operatives"]) {
  const order = new Map((state.characters?.map(c => c.id) ?? Object.keys(state.operativeStatsById ?? {}))
    .map((id, i) => [id, i]));
  const rank = (op: typeof ops[number]) => op.isSubstitute ? Infinity : order.get(op.id) ?? Infinity;
  return [...ops].sort((a, b) => rank(a) - rank(b));
}

function provinceEncounter(state: RulesState, native: string | null | undefined,
  e: Extract<Effect, { kind: "trigger_creature_encounter" }>, enemyControls: boolean, used: ReadonlySet<string>) {
  if (native) {
    const creature = state.creatures?.find(c => c.id === native);
    if (!creature) return;
    if (!creature.oncePerGame || !used.has(native)) return { creature, source: "creature" };
  }
  if (!e.fallbackDroneCount || (!enemyControls && (native || e.fallbackRequiresOpponentControl))) return;
  const fallback = state.sentryFallbacks?.[e.fallbackDroneCount === 2 ? "two" : "one"];
  const creature = state.creatures?.find(c => c.id === fallback);
  return creature && { creature, source: "security_drones" };
}

export function provinceUnitOptions(state: RulesState, env: RulesEnvironState, role: Group["role"], effect: UnitEffect) {
  const areas = effect.kind === "eliminate_enemy_units" && effect.targetScope === "planet"
    ? state.planets[env.planetId]!.environIds : [env.id];
  const candidates = orderedUnitIds(state, areas.flatMap(id => state.environs[id]?.unitIds ?? []))
    .filter(id => {
      const u = state.units[id];
      return u && u.role !== role && (!u.status || u.status === "on_map");
    });
  if (effect.kind === "eliminate_enemy_units") {
    const unitIds = candidates.filter(id => !effect.staticMilitiaOnly ||
      (!state.units[id]!.mobile && state.units[id]!.environCombat === 1));
    return [{ count: Math.min(effect.maxUnits, unitIds.length), unitIds }].filter(o => o.count > 0);
  }
  return effect.removeOptions.map(({ count, unitCategory }) => ({
    count, unitIds: candidates.filter(id => {
      const u = state.units[id]!;
      const base = state.unitTemplates?.find(t => t.id === u.templateId);
      if (!base) return false;
      const tpl = resolveEffectiveUnitTemplate(base, "province");
      return tpl.category === unitCategory && !["elite", "specialist_ambush", "space"].includes(u.unitClass ?? tpl.unitClass ?? "");
    }),
  })).filter(o => o.count > 0 && o.unitIds.length >= o.count);
}

/** Validate the complete selection before changing any stack or pool. */
export function applyProvinceUnitTargets<S extends RulesState>(state: S, env: RulesEnvironState, role: Group["role"],
  effect: UnitEffect, ids: readonly string[], events: ForwardModelEvent[]): S {
  if (state.tier !== "province" || !ids.length || new Set(ids).size !== ids.length ||
      !provinceUnitOptions(state, env, role, effect).some(o => o.count === ids.length &&
        ids.every(id => o.unitIds.includes(id)))) return state;
  const units = { ...state.units };
  const environs = { ...state.environs };
  const pool = { ...state.province?.unitPoolRemaining };
  const planets = new Set<string>();
  const eliminated = { insurgent: { ...state.province?.publicEliminatedUnitCountsByTemplate?.insurgent },
    hegemony: { ...state.province?.publicEliminatedUnitCountsByTemplate?.hegemony } };
  const scope = state.optionContext?.["revealScopeId"];
  if (scope) for (const unit of Object.values(units)) {
    if (unit.revealedThroughCombatScopeId !== scope) continue;
    const { revealedThroughCombatScopeId: _scope, ...rest } = unit;
    units[unit.id] = { ...rest, revealed: !!(rest.revealedThroughSearchScopeId ||
      rest.revealedThroughHyperjumpTransitId || rest.revealedThroughTurn) };
  }
  const removedUnits = orderedUnitIds(state, ids).map(id => {
    const u = units[id]!;
    const area = environs[u.environId]!;
    planets.add(area.planetId);
    environs[area.id] = { ...area, unitIds: area.unitIds.filter(uid => uid !== id) };
    delete units[id];
    eliminated[u.role][u.templateId] = (eliminated[u.role][u.templateId] ?? 0) + 1;
    pool[u.templateId] = (pool[u.templateId] ?? 0) + 1;
    return { unitId: id, templateId: u.templateId };
  });
  if (effect.kind === "subvert_enemy_units") {
    const templates = (state.unitTemplates ?? []).map(t => resolveEffectiveUnitTemplate(t, "province"))
      .map(t => t.category === "insurgent_garrison" && t.unitClass === "ground" ? { ...t, unitClass: "garrison" as const } : t);
    const terrain = env.environType as EnvironType;
    const tpl = selectSubversionSpawnTemplate(templates, role, effect.spawnUnitCategory, terrain, pool);
    let spawnedUnitId: string | null = null;
    let spawnedStatus = "withheld";
    if (tpl) {
      const creationOrdinal = 1 + Math.max(0, ...[...Object.values(state.units), ...(state.withheldRebels ?? [])]
        .map(u => u.creationOrdinal ?? u.creationRank ?? 0));
      spawnedUnitId = "subvert_" + state.obsSeq + "_" + creationOrdinal;
      const usage = computeEnvironStackingUsage(Object.values(units).map(u => ({ ...u, status: u.status ?? "on_map" })), env.id, role);
      spawnedStatus = usage >= (env.size ?? Infinity) ? "withheld" : "on_map";
      const unit = { id: spawnedUnitId, role, templateId: tpl.id, status: spawnedStatus, creationOrdinal,
        environId: env.id, environCombat: tpl.environCombat, spaceCombat: tpl.spaceCombat,
        mobile: tpl.mobile, revealed: true, environAffinity: terrain, ...(tpl.unitClass && { unitClass: tpl.unitClass }) };
      pool[tpl.id] = pool[tpl.id]! - 1;
      if (spawnedStatus === "withheld") state = { ...state, withheldRebels: [...(state.withheldRebels ?? []), unit] };
      else {
        units[unit.id] = unit;
        environs[env.id] = { ...environs[env.id]!, unitIds: [...environs[env.id]!.unitIds, unit.id] };
      }
    }
    events.push({ kind: "units.subverted", data: { environId: env.id, removedUnits, spawnedUnitId, spawnedStatus } });
  } else events.push({ kind: "units.eliminated", data: { removedUnits } });
  return { ...state, units, environs, planets: recomputePlanetsControl(state, state.planets, environs, units, [...planets]),
    ...(state.province && { province: { ...state.province, unitPoolRemaining: pool,
      publicEliminatedUnitCountsByTemplate: eliminated } }) };
}

/** Continue the suspended effect queue once for a complete missions.chooseTarget submission. */
export function resumeProvinceUnitTargets<S extends RulesState>(state: S, data: Readonly<Record<string, unknown>>,
  chance: ChanceSource, events: ForwardModelEvent[], step: typeof import("./step.js").step): S {
  const pending = state.pendingEffectChoice;
  const context = state.optionContext;
  if (!pending?.unitEffect || context?.["targetKind"] !== "unit") return state;
  const env = state.environs[String(context["environId"])];
  const group = env?.missionGroups.find(g => g.id === pending.groupId);
  if (!env || !group) return state;
  const selected = data["unitIds"] ?? (context["requiredCount"] === 1 && !context["subvertOptions"]
    ? [data["targetId"]] : undefined);
  if (!Array.isArray(selected) || !selected.every(id => typeof id === "string")) return state;
  const next = applyProvinceUnitTargets(state, env, group.role, pending.unitEffect, selected, events);
  if (next === state) return state;
  return applyMissionEffects<S>({ ...next, optionContext: null, pendingEffectChoice: null, hasActiveDecision: false,
    activeDecisionKind: null, activeDecisionOrdinal: null }, next.environs[env.id]!, group, pending.remaining,
    chance, events, step, state.pendingMissionCard ?? "");
}

export function stripPossession(op: RulesEnvironState["operatives"][number], id: string) {
  const ownedPossessionIds = op.ownedPossessionIds?.filter(pid => pid !== id) ?? null;
  const uses = { ...op.possessionModeUsesThisPhase };
  delete uses[id];
  return { ...op, ownedPossessionIds, possessionCount: op.possessionCount === null ? null : ownedPossessionIds?.length ?? 0,
    ...(op.possessionModeUsesThisPhase && { possessionModeUsesThisPhase: uses }),
    ...(op.statModifiers && { statModifiers: op.statModifiers.filter(m => m.ownedPossessionId !== id) }) };
}

export function setInoperative<S extends RulesState>(state: S, id: string, value: boolean): S {
  if (!state.province) return state;
  const ids = new Set(state.province.inoperativePossessionIds);
  if (value) ids.add(id);
  else ids.delete(id);
  return { ...state, province: { ...state.province, inoperativePossessionIds: [...ids] } };
}

/** Resolve fatal equipment losses against the surviving stack before discarding the owners. */
export function removeMissionFatalities<S extends RulesState>(
  state: S, area: RulesEnvironState, killed: ReadonlySet<string>,
) {
  const unavailable = new Set(state.unavailablePossessionIds);
  let transports = state.transports;
  const ordered = state.tier === "province" ? orderedOperatives(state, area.operatives) : area.operatives;
  let survivors = area.operatives.filter(op => !killed.has(op.id));
  for (const victim of ordered) {
    if (!killed.has(victim.id)) continue;
    for (const id of victim.ownedPossessionIds ?? []) {
      unavailable.add(id);
      if (state.tier === "province") state = setInoperative(state, id, false);
    }
    const ship = victim.transportId;
    if (!ship) continue;
    const exclusive = transports?.some(t => t.id === ship && t.exclusivePilotId === victim.id);
    const recipient = !exclusive && (state.tier === "province" ? orderedOperatives(state, survivors) : survivors).find(op => op.role === victim.role && !op.transportId &&
      (op.lane === "military_stack" || op.lane === "mission_stack"));
    if (recipient) {
      survivors = survivors.map(op => op === recipient
        ? { ...op, transportId: ship, transportDamaged: !!victim.transportDamaged } : op);
    } else if (exclusive || area.unitIds.some(id => state.units[id]?.role === victim.role)) {
      // A ship held by military, like a removed exclusive ship, is unavailable for deck draws.
      transports = transports?.filter(t => t.id !== ship);
    }
  }
  return { state: { ...state, ...(transports && { transports }), unavailablePossessionIds: [...unavailable] },
    operatives: survivors };
}

type TemporaryDuration = "combat_round" | "combat" | "phase" | "until_next_same_segment";

/** Modifiers left after a boundary, or null when none expired. Entries without a lifetime never expire. */
export function unexpiredStatModifiers(
  op: RulesEnvironState["operatives"][number], durations: readonly TemporaryDuration[], turn: number, phase: string,
) {
  const kept = op.statModifiers?.filter(mod => {
    if (!mod.duration || mod.duration === "passive" || !durations.includes(mod.duration)) return true;
    if (mod.duration !== "until_next_same_segment") return false;
    if (mod.expiresAtTurn !== undefined && turn > mod.expiresAtTurn) return false;
    return !(mod.expiresAtTurn === turn && mod.expiresAtPhase === phase);
  });
  return kept && kept.length !== op.statModifiers!.length ? kept : null;
}

/** True when an operative's wounds meet the Endurance left by its remaining modifiers. */
export function exceedsEndurance(state: RulesState, op: RulesEnvironState["operatives"][number]): boolean {
  return (op.lane === "mission_stack" || op.lane === "military_stack") && op.wounds >= getEffectiveOperativeStat(
    { wounds: op.wounds, activeModifiers: op.statModifiers ?? [] },
    state.operativeStatsById?.[op.id]?.endurance ?? 3, "endurance");
}

/** Expire temporary modifiers on entering `phase`, then remove operatives they were keeping alive. */
export function expireStatModifiers<S extends RulesState>(
  state: S, durations: readonly TemporaryDuration[], turn: number, phase: string,
): S {
  for (const id of Object.keys(state.environs)) {
    const area = state.environs[id]!;
    const killed = new Set<string>();
    let changed = false;
    const operatives = area.operatives.map(op => {
      const statModifiers = unexpiredStatModifiers(op, durations, turn, phase);
      if (!statModifiers) return op;
      changed = true;
      const updated = { ...op, statModifiers };
      if (exceedsEndurance(state, updated)) killed.add(op.id);
      return updated;
    });
    if (!changed) continue;
    const eliminated = { ...(state.eliminatedOperativesByRole ?? { insurgent: 0, hegemony: 0 }) };
    for (const op of operatives) if (killed.has(op.id)) eliminated[op.role]++;
    const result = removeMissionFatalities(state, { ...area, operatives }, killed);
    state = { ...result.state, ...(killed.size && { eliminatedOperativesByRole: eliminated }),
      environs: { ...result.state.environs, [id]: { ...area, operatives: result.operatives,
        missionGroups: killed.size ? area.missionGroups.map(group => {
          if (!group.memberIds.some(m => killed.has(m))) return group;
          const memberIds = group.memberIds.filter(m => !killed.has(m));
          return { ...group, memberIds, aborted: group.aborted || !memberIds.length };
        }) : area.missionGroups } } };
  }
  return state;
}

/** Mutate only the caller's copy of the environ map. */
export function removePlanetCamps(environs: Record<string, RulesEnvironState>, ids: readonly string[]) {
  for (const id of ids) {
    const area = environs[id];
    if (area?.hasInsurgentCamp) environs[id] = { ...area, hasInsurgentCamp: false };
  }
}

/** Resolve the event before freezing letter recipients. Combat suspends this card. */
export function resolveCardEvent<S extends RulesState>(
  state: S, env: RulesEnvironState, cardId: string, event: ActionEventDef, chance: ChanceSource,
  events: ForwardModelEvent[], step: typeof import("./step.js").step, offerResponse: boolean,
): S {
  const role = state.activeTurnRole;
  const history = [...(state.missionEventHistory ?? [])];
  const groups = env.missionGroups.filter(g => g.role === role && !g.aborted && !g.isCamp &&
    g.memberIds.some(id => env.operatives.some(op => op.id === id && op.lane === "mission_stack")));
  if (state.tier === "province") {
    groups.sort((a, b) => (a.creationRank ?? Infinity) - (b.creationRank ?? Infinity));
    const effect = event.effects.find(e => e.kind === "trigger_creature_encounter");
    if (effect) {
      const native = state.encounterSystems?.flatMap(s => s.planets).find(p => p.id === env.planetId)
        ?.environs.find(e => e.id === env.id)?.creatureId;
      const encounter = provinceEncounter(state, native, effect,
        state.planets[env.planetId]?.actualController === (role === "insurgent" ? "hegemony" : "insurgent"),
        new Set(state.oncePerGameCreaturesUsed));
      if (encounter?.source !== "creature") event = { ...event,
        tags: encounter ? event.fallbackTags ?? ["security_drones"] : [] };
    }
  }
  const matching = groups.filter(g => !event.onlyIfMissionCodesActive || event.onlyIfMissionCodesActive.includes(g.missionCode));
  if (!matching.length || (event.availableTiers && !event.availableTiers.includes(state.tier)) ||
      (!event.repeatableForDistinctGroups && history.includes("event:" + event.id)) ||
      (event.conflictGroup && history.includes("conflict:" + event.conflictGroup)) ||
      (history.includes("block_creatures") && event.tags.includes("creature")) ||
      (history.includes("block_enemy_search") && event.effects.some(e => e.kind === "trigger_search"))) return state;
  const tag = event.tags.find(t => t === "creature" || t === "abort_diplomacy" || (state.tier === "province" && t === "security_drones"));
  if (offerResponse && role === "insurgent" && tag && !(state.tier === "province" ? state.province?.itemRespondOptOutsByRole?.[role] ?? state.eventOptOuts
    : state.eventOptOuts)?.includes("event:" + tag)) {
    return { ...state, hasActiveDecision: true, activeDecisionKind: "item.respond", activeDecisionOwnerRole: role,
      activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1, pendingMissionCard: cardId,
      itemResponseContext: { environId: env.id, eventId: event.id, eventTags: event.tags,
        trigger: "on_action_card_drawn", triggerKey: "event:" + tag } };
  }
  const roll = (key: string, count: number) => chance.resolve(makeDieRollNode(event.id + "_" + key, count));
  const target = state.tier === "province" && event.targetScope === "random_mission_group"
    ? chance.resolve(makeUniformDiscreteNode(event.id + "_target", matching))
    : event.targetScope === "random_mission_group" && groups.length > 1
    ? groups[roll("target", groups.length) - 1]! : matching[0]!;
  return applyMissionEffects(state, env, target, event.effects, chance, events, step, cardId, event);
}

export function applyMissionEffects<S extends RulesState>(
  state: S, env: RulesEnvironState, target: RulesEnvironState["missionGroups"][number], effects: readonly Effect[],
  chance: ChanceSource, events: ForwardModelEvent[], step: typeof import("./step.js").step,
  cardId = "", event?: ActionEventDef, operativeTargets?: readonly string[],
): S {
  const province = state.tier === "province";
  const role = target.role;
  const enemy = role === "insurgent" ? "hegemony" : "insurgent";
  const history = [...(state.missionEventHistory ?? [])];
  const roll = (key: string, count: number) =>
    province && key !== "table" ? chance.resolve(makeUniformDiscreteNode((event?.id ?? target.id) + "_" + key,
      Array.from({ length: count }, (_, i) => i + 1))) :
    chance.resolve(makeDieRollNode((event?.id ?? "failure_" + target.id) + "_" + key, count));
  let planet = state.planets[env.planetId]!;
  let ops = env.operatives;
  let missions = env.missionGroups;
  const military = env.unitIds.filter(id => state.units[id]?.role === enemy &&
    (!province || !state.units[id]?.status || state.units[id]?.status === "on_map"));
  if (province) military.splice(0, military.length, ...orderedUnitIds(state, military));
  const ordered = province ? orderedOperatives(state, ops) : ops;
  const opponents = ordered.filter(o => o.role === enemy && !o.disabledThisPhase &&
    (o.lane === "military_stack" || o.lane === "mission_stack"));
  const def = state.encounterSystems?.flatMap(s => s.planets).find(p => p.id === planet.id)
    ?.environs.find(e => e.id === env.id);
  const matches = (c: Condition): boolean => {
    switch (c.kind) {
      case "not": return !matches(c.condition);
      case "all_of": return c.conditions.every(matches);
      case "any_of": return c.conditions.some(matches);
      case "environ_type_in": return c.types.some(type => type === (def?.environType ?? env.environType));
      case "has_coup_rating": return ((def ? def.coupRating : env.coupRating) != null) === c.expected;
      case "has_coup_marker": return planet.coupMarker === c.expected;
      case "friendly_camp_in_environ": return env.hasInsurgentCamp === c.expected;
      case "planet_control_state": return c.states.some(status => status === planet.controlState);
      case "planet_loyalty_in": return c.levels.some(level => level === planet.loyalty);
      case "actor_role": return role === c.role;
      case "planet_controlled_by": return planet.actualController ===
        (c.controller === "opponent" ? enemy : c.controller === "actor" ? role : c.controller);
      case "loyalty_favors": {
        const side = c.side === "phasing" ? role : c.side === "non_phasing" ? enemy : c.side;
        return (planet.loyalty ?? 0) * (side === "insurgent" ? -1 : 1) > 0;
      }
      case "group_any_min_stat": return target.memberIds.some(id => {
        const stats: Readonly<Record<string, number | undefined>> = state.operativeStatsById?.[id] ?? {};
        const op = ops.find(o => o.id === id);
        if (!op) return false;
        if (c.stat !== "combat") return (stats[c.stat] ?? 0) >= c.min;
        const bonus = (state.combatBoosts ?? []).reduce((sum, b) => sum + (b.id === id ? b.delta : 0), 0);
        const base = (stats["combat"] ?? 0) - bonus;
        return (c.useEffective ? Math.max(0, base - op.wounds) + bonus : base) >= c.min;
      });
      case "enemy_leader_with_military": return military.length > 0 &&
        ops.some(o => o.role === enemy && o.lane === "military_stack" &&
          getEffectiveOperativeStat({ wounds: o.wounds, activeModifiers: o.statModifiers ?? [] },
            state.operativeStatsById?.[o.id]?.leadership ?? 0, "leadership") >= 1);
      case "enemy_present_in_environ": return (c.unitKind !== "operative" && military.length > 0) ||
        (c.unitKind !== "military" && opponents.length > 0);
      case "base_state": return planet.actualController === (c.owner === "actor" ? role : enemy) &&
        planet.pdbStatus === c.status && planet.pdbLevel >= (c.minLevel ?? 0);
      case "mission_code_in": return c.codes.includes(target.missionCode);
      default: return false;
    }
  };
  if (event) {
    if (event.when && !matches(event.when)) return state;
    history.push("event:" + event.id);
    if (event.conflictGroup) history.push("conflict:" + event.conflictGroup);
    events.push({ kind: "mission.event", data: { cardId, eventId: event.id, groupId: target.id } });
  }
  const queue = [...effects];
  let pendingChoice: RulesState["pendingEffectChoice"];
  let revealScopeId: string | undefined;
  let subvertOptions: ReturnType<typeof provinceUnitOptions> | undefined;
  let pendingTargets: string[] | undefined;
  let targetKind: "unit" | "operative" = "unit";
  let requiredCount = 1;
  let chooser = role;
  let selection = state.optionContext?.["selected"];
  let encounter: Record<string, unknown> | undefined;
  let search: string | undefined;
  const searchTypes: string[] = [];
  let chooseForce = false;
  let removeCamps = false;
  const encountered = new Set<string>();
  const used = new Set(state.oncePerGameCreaturesUsed);
  const losses: string[] = [];
  const killed = new Set<string>();
  while (queue.length) {
    const e = queue.shift()!;
    switch (e.kind) {
      case "conditional": queue.unshift(...(matches(e.when) ? e.then : e.else ?? [])); break;
      case "choose_one": {
        const feasible = e.options.filter(o => !o.feasibleWhen || matches(o.feasibleWhen));
        if (e.chooser !== "random" && feasible.length > 1 && !feasible.some(o => o.id === selection)) {
          chooser = e.chooser === "non_phasing" ? enemy : role;
          pendingChoice = { groupId: target.id, choices: feasible, remaining: queue.splice(0),
            stage: cardId ? "event" : "failure" };
          break;
        }
        const selected = e.chooser === "random" && feasible.length > 1
          ? feasible[roll("choice", feasible.length) - 1]
          : feasible.find(o => o.id === selection) ?? feasible[0];
        if (selected?.id === selection) selection = undefined;
        if (selected) queue.unshift(...selected.effects);
        break;
      }
      case "roll_table": {
        const die = roll("table", 6);
        queue.unshift(...(e.rows.find(r => die >= r.from && die <= r.to)?.effects ?? []));
        break;
      }
      case "modify_bonus_draws":
        missions = missions.map(g => g.id === target.id
          ? { ...g, bonusDrawDelta: province ? accumulateGroupBonusDrawDelta(g.bonusDrawDelta, e.delta) : (g.bonusDrawDelta ?? 0) + e.delta } : g);
        break;
      case "abort_mission":
        if (e.targetMissionCodes === "all_in_group" || e.targetMissionCodes.includes(target.missionCode)) {
          if (province && target.missionCode === "E" && !missions.find(g => g.id === target.id)?.aborted &&
              planet.loyalty !== null && !isLoyaltyLocked(planet.controlState as PlanetControlState)) {
            planet = { ...planet, loyalty: shiftLoyaltyValue(planet.loyalty as LoyaltyLevel, 1, "toward_opponent", role) };
          }
          missions = missions.map(g => g.id === target.id ? { ...g, aborted: true } : g);
          events.push({ kind: "mission.aborted", data: { groupId: target.id } });
        }
        break;
      case "shift_loyalty":
      case "set_loyalty":
        if (planet.loyalty !== null && !isLoyaltyLocked(planet.controlState as PlanetControlState)) {
          planet = { ...planet, loyalty: e.kind === "set_loyalty" ? e.level :
            shiftLoyaltyValue(planet.loyalty as LoyaltyLevel, e.delta, e.direction, role),
            coupMarker: planet.coupMarker || (e.kind === "shift_loyalty" && !!e.placeCoupMarker) };
          if (planet.loyalty !== null && planet.loyalty <= -1) removeCamps = true;
        }
        break;
      case "set_pdb_status":
        planet = recomputePlanetsControl(state, { ...state.planets, [planet.id]: { ...planet, pdbStatus: e.status } },
          state.environs, state.units, [planet.id])[planet.id]!;
        break;
      case "subvert_enemy_units":
      case "eliminate_enemy_units": {
        if (province) {
          const options = provinceUnitOptions(state, env, role, e);
          if (!options.length) break;
          const first = options[0]!;
          const random = e.chooser === "random";
          if (!random && (options.length > 1 || first.unitIds.length > first.count)) {
            chooser = e.chooser === "non_phasing" ? enemy : role;
            pendingTargets = orderedUnitIds(state, [...new Set(options.flatMap(o => o.unitIds))]);
            const units = { ...state.units };
            for (const id of pendingTargets) {
              const u = units[id]!;
              if (u.role === chooser || u.revealed || state.unitTemplates?.find(t => t.id === u.templateId)?.hiddenStrength === false) continue;
              revealScopeId ??= "target_" + state.obsSeq;
              units[id] = { ...u, revealed: true, revealedThroughCombatScopeId: revealScopeId };
            }
            if (revealScopeId) state = { ...state, units };
            if (e.kind === "subvert_enemy_units") subvertOptions = options;
            else requiredCount = first.count;
            pendingChoice = { groupId: target.id, choices: [], remaining: queue.splice(0), unitEffect: e,
              stage: cardId ? "event" : "failure" };
            break;
          }
          const pool = [...first.unitIds];
          const chosen = Array.from({ length: first.count }, (_, i) =>
            pool.splice(random ? roll("unit_" + i, pool.length) - 1 : 0, 1)[0]!);
          state = applyProvinceUnitTargets({ ...state, planets: { ...state.planets, [planet.id]: planet } },
            env, role, e, chosen, events);
          env = state.environs[env.id]!;
          planet = state.planets[planet.id]!;
          break;
        }
        if (e.kind === "subvert_enemy_units") break;
        if (e.maxUnits <= 0) break;
        const areas = e.targetScope === "planet" ? planet.environIds : [env.id];
        const candidates = areas.flatMap(id => state.environs[id]?.unitIds ?? []).filter(id => {
          const unit = state.units[id];
          return unit?.role === enemy && !losses.includes(id) &&
            (!e.staticMilitiaOnly || (!unit.mobile && unit.environCombat === 1));
        });
        if (e.chooser === "random") {
          for (let i = 0; i < e.maxUnits && candidates.length; i++) {
            const index = candidates.length === 1 ? 0 : roll("unit_" + i, candidates.length) - 1;
            losses.push(candidates.splice(index, 1)[0]!);
          }
        } else if (candidates.length > e.maxUnits) {
          chooser = e.chooser === "non_phasing" ? enemy : role;
          pendingTargets = candidates.sort();
          if (e.maxUnits > 1) queue.unshift({ ...e, maxUnits: e.maxUnits - 1 });
          pendingChoice = { groupId: target.id, choices: [], remaining: queue.splice(0),
            stage: cardId ? "event" : "failure" };
        } else losses.push(...candidates);
        break;
      }
      case "record_popular_surge": planet = { ...planet, popularSurgeEnvironId: env.id }; break;
      case "set_mission_phase_flag": {
        if (e.flag === "grant_extra_bonus_draw") {
          const amount = typeof e.value === "number" ? e.value : province ? Number(e.value) : 1;
          if (province) {
            state = { ...state, missionPhaseExtraBonusDraws:
              Math.max(0, Math.min(32, (state.missionPhaseExtraBonusDraws ?? 0) + amount)) };
            break;
          }
          for (let i = 0; i < amount; i++) history.push(e.flag);
        } else if (e.value && !history.includes(e.flag)) history.push(e.flag);
        else if (!e.value && history.includes(e.flag)) history.splice(history.indexOf(e.flag), 1);
        break;
      }
      case "detect_operatives":
        ops = ops.map(o => o.lane === "mission_stack" && (e.scope === "mission_group" ? target.memberIds.includes(o.id) :
          o.role === (e.scope === "phasing_in_environ" ? role : enemy)) ? { ...o, detected: true } : o);
        break;
      case "lose_possession": {
        if (!province) break;
        const owned = new Set(ops.filter(o => target.memberIds.includes(o.id) && !killed.has(o.id))
          .flatMap(o => o.ownedPossessionIds ?? []));
        const pool = [...new Set([...(state.possessions ?? []).map(p => p.id), ...owned])].filter(id => owned.has(id));
        const unavailable = new Set(state.unavailablePossessionIds);
        for (let i = 0; i < e.count && pool.length; i++) {
          const [id] = pool.splice(e.chooser === "random" ? roll("possession_" + i, pool.length) - 1 : 0, 1);
          if (!id) continue;
          if (e.disposal === "destroy") unavailable.add(id);
          else unavailable.delete(id);
          ops = ops.map(o => o.ownedPossessionIds?.includes(id) ? stripPossession(o, id) : o);
          state = setInoperative(state, id, false);
          events.push({ kind: "possession.lost", data: { possessionId: id, disposal: e.disposal } });
        }
        state = { ...state, unavailablePossessionIds: [...unavailable] };
        break;
      }
      case "damage_transport": {
        const owner = province ? orderedOperatives(state, ops).find(o => target.memberIds.includes(o.id) && o.transportId)
          : target.memberIds.map(id => ops.find(op => op.id === id)).find(op => op?.transportId);
        if (!owner?.transportId) break;
        const transportId = owner.transportId;
        const destroyed = e.severity === "destroyed";
        const lost = destroyed || owner.transportDamaged;
        ops = ops.map(op => op === owner ? { ...op, transportDamaged: !lost,
          transportId: lost ? null : transportId } : op);
        if (destroyed && state.transports) {
          state = { ...state, transports: state.transports.filter(t => t.id !== transportId) };
        }
        events.push({ kind: "transport.damaged", data: { transportId, severity: e.severity } });
        break;
      }
      case "capture_mission_group":
        if (!e.requireEnemyPresenceInEnviron || military.length || opponents.length) {
          const guardedById = (province ? orderedOperatives(state, ops) : ops).find(o => o.role === enemy &&
            (o.lane === "mission_stack" || o.lane === "military_stack"))?.id ?? military[0] ?? null;
          const confiscated = new Set(state.unavailablePossessionIds);
          for (const id of target.memberIds) {
            const captive = ops.find(o => o.id === id && o.lane !== "prisoner" && !killed.has(id));
            if (!captive) continue;
            for (const item of captive.ownedPossessionIds ?? []) confiscated.add(item);
            const ship = captive.transportId;
            const exclusive = ship && state.transports?.some(t => t.id === ship && t.exclusivePilotId === id);
            const recipient = ship && !exclusive ? (province ? orderedOperatives(state, ops) : ops).find(o => o.role === role && !target.memberIds.includes(o.id) &&
              !killed.has(o.id) && !o.transportId && (o.lane === "mission_stack" || o.lane === "military_stack")) : undefined;
            if (ship && !recipient && state.transports && (exclusive || env.unitIds.some(uid => state.units[uid]?.role === role))) {
              state = { ...state, transports: state.transports.filter(t => t.id !== ship) };
            }
            ops = ops.map(o => o === captive ? { ...o, lane: "prisoner", detected: false, guardedById,
              transportId: null, transportDamaged: false, ownedPossessionIds: o.ownedPossessionIds === null ? null : [],
              possessionCount: o.possessionCount === null ? null : 0 } : o === recipient ? { ...o, transportId: ship, transportDamaged: !!captive.transportDamaged } : o);
          }
          state = { ...state, unavailablePossessionIds: [...confiscated] };
        }
        break;
      case "kill_operatives": {
        const ids = e.scope === "designated_target" ? [target.targetOperativeId] : target.memberIds;
        const candidates = ordered.filter(o => ids.includes(o.id) && !killed.has(o.id)).map(o => o.id);
        if (!province) candidates.sort();
        const count = e.count === "all" ? candidates.length : Math.min(e.count, candidates.length);
        if (!count) break;
        if (count < candidates.length && e.chooser !== "random" && !operativeTargets) {
          chooser = e.chooser === "non_phasing" ? enemy : role;
          pendingTargets = candidates;
          requiredCount = count;
          targetKind = "operative";
          pendingChoice = { groupId: target.id, choices: [], remaining: [e, ...queue.splice(0)],
            stage: cardId ? "event" : "failure" };
          break;
        }
        if (operativeTargets) {
          for (const id of operativeTargets) killed.add(id);
          operativeTargets = undefined;
        } else {
          for (let i = 0; i < count; i++) {
            const index = e.chooser === "random" && e.count !== "all" && candidates.length > 1
              ? roll("kill_" + i, candidates.length) - 1 : 0;
            killed.add(candidates.splice(index, 1)[0]!);
          }
        }
        break;
      }
      case "wound_operative": {
        const members = e.target === "any_mission_operative_in_environ"
          ? [...new Set(missions.filter(g => g.role === role && !g.aborted).flatMap(g => g.memberIds))]
          : e.target === "active_actor" ? target.memberIds.slice(0, 1) : target.memberIds;
        if (!province && e.target === "any_mission_operative_in_environ") (members as string[]).sort();
        const candidates = (province ? ordered.map(o => o.id).filter(id => members.includes(id)) : members).filter(id => !killed.has(id) && ops.some(op =>
          op.id === id && op.lane === "mission_stack"));
        if (!candidates.length) break;
        if (e.chooser !== "random" && candidates.length > 1 && !operativeTargets) {
          chooser = e.chooser === "non_phasing" ? enemy : role;
          pendingTargets = province ? [...candidates] : [...candidates].sort();
          targetKind = "operative";
          pendingChoice = { groupId: target.id, choices: [], remaining: [e, ...queue.splice(0)],
            stage: cardId ? "event" : "failure" };
          break;
        }
        const id = operativeTargets?.[0] ?? candidates[e.chooser === "random" && candidates.length > 1
          ? roll("wound", candidates.length) - 1 : 0]!;
        operativeTargets = undefined;
        ops = ops.map(o => {
          if (o.id !== id) return o;
          const wounds = o.wounds + e.wounds;
          if (wounds >= (state.operativeStatsById?.[id]?.endurance ?? 3)) killed.add(id);
          return { ...o, wounds };
        });
        break;
      }
      case "trigger_search": {
        if (search || (!military.length && (!e.allowTwoSearches || !opponents.length))) break;
        const eligible = missions.filter(g => g.role === role && !g.aborted && !g.isCamp &&
          (!e.onlyUnsearchedGroup || !g.searchedThisPhase) && g.memberIds.some(id =>
            !killed.has(id) && ops.some(op => op.id === id && op.lane === "mission_stack")));
        if (!eligible.length) break;
        if (province) eligible.sort((a, b) => (a.creationRank ?? Infinity) - (b.creationRank ?? Infinity));
        if (military.length) searchTypes.push("military");
        if (e.allowTwoSearches && opponents.length) searchTypes.push("operative");
        search = eligible[eligible.length === 1 ? 0 : roll("search_group", eligible.length) - 1]!.id;
        missions = missions.map(g => g.id === search ? { ...g, searchedThisPhase: true } : g);
        break;
      }
      case "found_attack": {
        const generators = province && state.variantFlags.unitDependentSquadGeneration
          ? military.filter(id => state.units[id]!.unitClass !== "specialist_ambush" && state.units[id]!.environCombat > 0)
          : military;
        if (e.attackers === "non_phasing_choice" && generators.length && opponents.length) {
          chooseForce = true;
          break;
        }
        const squad = e.attackers === "squad" || (e.attackers === "non_phasing_choice" && generators.length);
        if (province && squad && state.variantFlags.unitDependentSquadGeneration) {
          const pool = generators.map(id => state.units[id]!);
          if (!pool.length) break;
          const u = chance.resolve(makeUniformDiscreteNode("event_squad", pool));
          const profile = lookupUnitSquadProfile(u.environCombat, u.spaceCombat ?? 0) ??
            lookupSquadProfile(u.environCombat, false, state.tableOverrides);
          encounter = { source: "squad", mode: "firefight", attackerIds: [u.id], resolvedSquadProfile: profile };
          break;
        }
        if (squad ? military.length : opponents.length) encounter = {
          source: squad ? "squad" : "operatives", mode: "firefight", attackerIds: squad ? military : opponents.map(o => o.id),
        };
        break;
      }
      case "trigger_creature_encounter": {
        const fallback = e.fallbackDroneCount && (!e.fallbackRequiresOpponentControl || planet.actualController === enemy)
          ? state.sentryFallbacks?.[e.fallbackDroneCount === 2 ? "two" : "one"] : undefined;
        const resolved = province ? provinceEncounter(state, def?.creatureId, e, planet.actualController === enemy, used) : undefined;
        const creature = province ? resolved?.creature : state.creatures?.find(c => c.id === (def?.creatureId ?? fallback));
        if (!creature || encountered.has(creature.id) || used.has(creature.id)) break;
        if (creature.oncePerGame) used.add(creature.id);
        if (creature.attackWhen && !matches(creature.attackWhen)) break;
        encountered.add(creature.id);
        queue.unshift(...(creature.onEncounter ?? []));
        if (creature.combatMode !== "non_combat") encounter = {
          source: resolved?.source ?? (def?.creatureId ? "creature" : "security_drones"), creatureId: creature.id,
          mode: creature.combatMode, breakOffPolicy: creature.breakOff ?? "normal",
        };
        break;
      }
      case "trigger_residents_encounter": {
        if (e.ignoreIfInsurgentOnRebelliousPlanet && role === "insurgent" &&
            ["rebellion", "insurgent_controlled"].includes(planet.controlState)) break;
        const species = state.speciesProfiles?.find(s => s.id === def?.speciesTags?.[0]);
        if (species) encounter = { source: "hostile_residents", speciesId: species.id, mode: species.combatMode };
        break;
      }
    }
  }
  if (killed.size) {
    const result = removeMissionFatalities(state, { ...env, operatives: ops }, killed);
    state = result.state;
    ops = result.operatives;
  }
  const eliminated = { ...(state.eliminatedOperativesByRole ?? { insurgent: 0, hegemony: 0 }) };
  for (const op of env.operatives) if (killed.has(op.id)) eliminated[op.role]++;
  const environs = { ...state.environs, [env.id]: { ...env, operatives: ops, missionGroups: missions } };
  if (removeCamps) removePlanetCamps(environs, planet.environIds);
  let next: S = { ...state, ...(used.size && { oncePerGameCreaturesUsed: [...used] }), missionEventHistory: history, eliminatedOperativesByRole: eliminated,
    planets: { ...state.planets, [planet.id]: planet },
    environs };
  if (losses.length) {
    const result = step(next, { type: "loss.allocate", data: { unitIds: losses } }, chance);
    events.push(...result.events);
    next = result.state;
  }
  if (search || killed.size || ops.some(o => o.lane === "prisoner" && target.memberIds.includes(o.id))) {
    const after = next.environs[env.id]!;
    const missionGroups = after.missionGroups.map(g => {
      if (g.role !== role || g.isCamp) return g;
      const memberIds = g.memberIds.filter(id => after.operatives.some(o => o.id === id && o.lane === "mission_stack"));
      return { ...g, memberIds, aborted: g.aborted || !memberIds.length };
    });
    next = { ...next, environs: { ...next.environs, [env.id]: { ...after, missionGroups } } };
  }
  if (pendingChoice) return { ...next, pendingMissionCard: cardId || null, pendingEffectChoice: pendingChoice,
    hasActiveDecision: true, activeDecisionOwnerRole: chooser, activeDecisionKind: pendingTargets ? "missions.chooseTarget" : "event.chooseOption",
    activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
    optionContext: pendingTargets ? { environId: env.id, eligibleTargetIds: pendingTargets, targetKind,
      ...(revealScopeId && { revealScopeId }), ...(subvertOptions ? { subvertOptions } : (province || requiredCount > 1) && { requiredCount }) } :
      { environId: env.id, ...(event && { eventId: event.id }),
      options: pendingChoice.choices.map(o => o.id) } };
  if (search) return { ...next, pendingMissionCard: cardId || null, hasActiveDecision: true,
    activeDecisionOwnerRole: enemy, activeDecisionKind: "search.declare",
    activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
    searchResponseContext: { environId: env.id, targetGroupId: search, remainingSearchTypes: searchTypes } };
  if (chooseForce && target.memberIds.some(id => !killed.has(id))) {
    return { ...next, pendingMissionCard: cardId, hasActiveDecision: true, activeDecisionOwnerRole: enemy,
      activeDecisionKind: "event.chooseForce", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
      operativeCombatContext: { environId: env.id, groupId: target.id, options: ["squad", "operatives"] } };
  }
  const defenderIds = province ? [...target.memberIds.filter(id => !killed.has(id)), ...(target.sovereignIds ?? [])] : target.memberIds;
  if (!encounter || !defenderIds.some(id => !killed.has(id))) return next;
  if (encounter["source"] === "squad" || encounter["source"] === "operatives") {
    return { ...next, pendingMissionCard: cardId, hasActiveDecision: true, activeDecisionOwnerRole: enemy,
      activeDecisionKind: "opcombat.engage", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
      operativeCombatContext: { ...encounter, groupId: target.id, environId: env.id, defenderIds,
        round: 1, passAllowed: false, allowedModes: encounter["source"] === "squad" ? ["firefight"] : ["hand_to_hand", "firefight"] } };
  }
  return { ...next, pendingMissionCard: cardId, hasActiveDecision: true, activeDecisionOwnerRole: role,
    activeDecisionKind: "opcombat.posture", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
    operativeCombatContext: { ...encounter, groupId: target.id, environId: env.id, defenderIds, round: 1, objective: "kill" } };
}
