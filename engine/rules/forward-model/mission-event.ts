import { getEffectiveOperativeStat } from "../../core/operative-stats.js";
import type { ActionEventDef, Condition, Effect } from "../../core/campaign.js";
import type { LoyaltyLevel, PlanetControlState } from "../../core/ids.js";
import { isLoyaltyLocked, shiftLoyaltyValue } from "../queries/tables.js";
import { recomputePlanetsControl } from "./control.js";
import { makeDieRollNode } from "./chance.js";
import type { ChanceSource, ForwardModelEvent, RulesEnvironState, RulesState } from "./types.js";

/** Resolve fatal equipment losses against the surviving stack before discarding the owners. */
export function removeMissionFatalities<S extends RulesState>(
  state: S, area: RulesEnvironState, killed: ReadonlySet<string>,
) {
  const unavailable = new Set(state.unavailablePossessionIds);
  let transports = state.transports;
  let survivors = area.operatives.filter(op => !killed.has(op.id));
  for (const victim of area.operatives) {
    if (!killed.has(victim.id)) continue;
    for (const id of victim.ownedPossessionIds ?? []) unavailable.add(id);
    const ship = victim.transportId;
    if (!ship) continue;
    const exclusive = transports?.some(t => t.id === ship && t.exclusivePilotId === victim.id);
    const recipient = !exclusive && survivors.find(op => op.role === victim.role && !op.transportId &&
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
  const matching = groups.filter(g => !event.onlyIfMissionCodesActive || event.onlyIfMissionCodesActive.includes(g.missionCode));
  if (!matching.length || (event.availableTiers && !event.availableTiers.includes(state.tier)) ||
      (!event.repeatableForDistinctGroups && history.includes("event:" + event.id)) ||
      (event.conflictGroup && history.includes("conflict:" + event.conflictGroup)) ||
      (history.includes("block_creatures") && event.tags.includes("creature")) ||
      (history.includes("block_enemy_search") && event.effects.some(e => e.kind === "trigger_search"))) return state;
  const tag = event.tags.find(t => t === "creature" || t === "abort_diplomacy");
  if (offerResponse && role === "insurgent" && tag && !state.eventOptOuts?.includes("event:" + tag)) {
    return { ...state, hasActiveDecision: true, activeDecisionKind: "item.respond", activeDecisionOwnerRole: role,
      activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1, pendingMissionCard: cardId,
      itemResponseContext: { environId: env.id, eventId: event.id, eventTags: event.tags,
        trigger: "on_action_card_drawn", triggerKey: "event:" + tag } };
  }
  const roll = (key: string, count: number) => chance.resolve(makeDieRollNode(event.id + "_" + key, count));
  const target = event.targetScope === "random_mission_group" && groups.length > 1
    ? groups[roll("target", groups.length) - 1]! : matching[0]!;
  return applyMissionEffects(state, env, target, event.effects, chance, events, step, cardId, event);
}

export function applyMissionEffects<S extends RulesState>(
  state: S, env: RulesEnvironState, target: RulesEnvironState["missionGroups"][number], effects: readonly Effect[],
  chance: ChanceSource, events: ForwardModelEvent[], step: typeof import("./step.js").step,
  cardId = "", event?: ActionEventDef, operativeTargets?: readonly string[],
): S {
  const role = target.role;
  const enemy = role === "insurgent" ? "hegemony" : "insurgent";
  const history = [...(state.missionEventHistory ?? [])];
  const roll = (key: string, count: number) =>
    chance.resolve(makeDieRollNode((event?.id ?? "failure_" + target.id) + "_" + key, count));
  let planet = state.planets[env.planetId]!;
  let ops = env.operatives;
  let missions = env.missionGroups;
  const military = env.unitIds.filter(id => state.units[id]?.role === enemy);
  const opponents = ops.filter(o => o.role === enemy && !o.disabledThisPhase &&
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
          ? { ...g, bonusDrawDelta: (g.bonusDrawDelta ?? 0) + e.delta } : g);
        break;
      case "abort_mission":
        if (e.targetMissionCodes === "all_in_group" || e.targetMissionCodes.includes(target.missionCode)) {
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
      case "eliminate_enemy_units": {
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
          const amount = typeof e.value === "number" ? e.value : 1;
          for (let i = 0; i < amount; i++) history.push(e.flag);
        } else if (e.value && !history.includes(e.flag)) history.push(e.flag);
        else if (!e.value && history.includes(e.flag)) history.splice(history.indexOf(e.flag), 1);
        break;
      }
      case "detect_operatives":
        ops = ops.map(o => o.lane === "mission_stack" && (e.scope === "mission_group" ? target.memberIds.includes(o.id) :
          o.role === (e.scope === "phasing_in_environ" ? role : enemy)) ? { ...o, detected: true } : o);
        break;
      case "damage_transport": {
        const owner = target.memberIds.map(id => ops.find(op => op.id === id)).find(op => op?.transportId);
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
          const guardedById = ops.find(o => o.role === enemy &&
            (o.lane === "mission_stack" || o.lane === "military_stack"))?.id ?? military[0] ?? null;
          const confiscated = new Set(state.unavailablePossessionIds);
          for (const id of target.memberIds) {
            const captive = ops.find(o => o.id === id && o.lane !== "prisoner" && !killed.has(id));
            if (!captive) continue;
            for (const item of captive.ownedPossessionIds ?? []) confiscated.add(item);
            const ship = captive.transportId;
            const exclusive = ship && state.transports?.some(t => t.id === ship && t.exclusivePilotId === id);
            const recipient = ship && !exclusive ? ops.find(o => o.role === role && !target.memberIds.includes(o.id) &&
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
        const candidates = ops.filter(o => ids.includes(o.id) && !killed.has(o.id)).map(o => o.id).sort();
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
          ? [...new Set(missions.filter(g => g.role === role && !g.aborted).flatMap(g => g.memberIds))].sort()
          : e.target === "active_actor" ? target.memberIds.slice(0, 1) : target.memberIds;
        const candidates = members.filter(id => !killed.has(id) && ops.some(op =>
          op.id === id && op.lane === "mission_stack"));
        if (!candidates.length) break;
        if (e.chooser !== "random" && candidates.length > 1 && !operativeTargets) {
          chooser = e.chooser === "non_phasing" ? enemy : role;
          pendingTargets = [...candidates].sort();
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
        if (military.length) searchTypes.push("military");
        if (e.allowTwoSearches && opponents.length) searchTypes.push("operative");
        search = eligible[eligible.length === 1 ? 0 : roll("search_group", eligible.length) - 1]!.id;
        missions = missions.map(g => g.id === search ? { ...g, searchedThisPhase: true } : g);
        break;
      }
      case "found_attack": {
        if (e.attackers === "non_phasing_choice" && military.length && opponents.length) {
          chooseForce = true;
          break;
        }
        const squad = e.attackers === "squad" || (e.attackers === "non_phasing_choice" && military.length);
        if (squad ? military.length : opponents.length) encounter = {
          source: squad ? "squad" : "operatives", mode: "firefight", attackerIds: squad ? military : opponents.map(o => o.id),
        };
        break;
      }
      case "trigger_creature_encounter": {
        const fallback = e.fallbackDroneCount && (!e.fallbackRequiresOpponentControl || planet.actualController === enemy)
          ? state.sentryFallbacks?.[e.fallbackDroneCount === 2 ? "two" : "one"] : undefined;
        const creature = state.creatures?.find(c => c.id === (def?.creatureId ?? fallback));
        if (!creature || encountered.has(creature.id) || used.has(creature.id)) break;
        if (creature.oncePerGame) used.add(creature.id);
        if (creature.attackWhen && !matches(creature.attackWhen)) break;
        encountered.add(creature.id);
        queue.unshift(...(creature.onEncounter ?? []));
        if (creature.combatMode !== "non_combat") encounter = {
          source: def?.creatureId ? "creature" : "security_drones", creatureId: creature.id,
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
    optionContext: pendingTargets ? { environId: env.id, eligibleTargetIds: pendingTargets, targetKind, ...(requiredCount > 1 && { requiredCount }) } :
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
  if (!encounter || !target.memberIds.some(id => !killed.has(id))) return next;
  if (encounter["source"] === "squad" || encounter["source"] === "operatives") {
    return { ...next, pendingMissionCard: cardId, hasActiveDecision: true, activeDecisionOwnerRole: enemy,
      activeDecisionKind: "opcombat.engage", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
      operativeCombatContext: { ...encounter, groupId: target.id, environId: env.id, defenderIds: target.memberIds,
        round: 1, passAllowed: false, allowedModes: encounter["source"] === "squad" ? ["firefight"] : ["hand_to_hand", "firefight"] } };
  }
  return { ...next, pendingMissionCard: cardId, hasActiveDecision: true, activeDecisionOwnerRole: role,
    activeDecisionKind: "opcombat.posture", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
    operativeCombatContext: { ...encounter, groupId: target.id, environId: env.id, defenderIds: target.memberIds, round: 1, objective: "kill" } };
}
