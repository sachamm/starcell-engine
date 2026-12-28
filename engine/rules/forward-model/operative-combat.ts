import { getEffectiveOperativeStat } from "../../core/operative-stats.js";
import type { StatKey } from "../../core/campaign.js";
import { compareOrdinal } from "../../core/canonical.js";
import { applyMissionEffects, exceedsEndurance, unexpiredStatModifiers } from "./mission-event.js";
import { combatItemModifiers } from "../possessions/combat-modifiers.js";
import type { Role } from "../../core/ids.js";
import type { DecisionKind } from "../../core/decisions.js";
import { applyShieldAndMode, clampOpcColumn, lookupSquadProfile, operativeDiffBaseColumn } from "../queries/tables.js";
import { lookupBreakOffThresholds, lookupOperativeCrtCell } from "../tables/operative-crt.js";
import { makeDieRollNode } from "./chance.js";
import type { ActionPayload, ChanceSource, ForwardModelEvent, ForwardStepResult, RulesState } from "./types.js";

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** Resume an encounter from the deciding seat's projected prompt. Keep rolls
 * and participant lists in the simulation until the round has been settled. */
export function stepOperativeCombat<S extends RulesState>(
  state: S, action: ActionPayload, chance: ChanceSource, step: typeof import("./step.js").step,
): ForwardStepResult<S> {
  const data = action.data ?? {};
  const ctx = state.operativeCombatContext ?? {};
  const owner = state.activeDecisionOwnerRole ?? state.viewerRole;
  const engaging = action.type === "opcombat.engage";
  const attacking = engaging || action.type === "opcombat.resolveDisabled";
  const defender: Role = attacking ? (owner === "insurgent" ? "hegemony" : "insurgent") : owner;
  const attacker = defender === "insurgent" ? "hegemony" : "insurgent";
  const targets = ids(ctx["disabledOperativeIds"] ?? ctx["defenderIds"] ?? ctx["targetOperativeIds"]);
  const location = ctx["environId"] ?? data["environId"];
  const env = typeof location === "string" ? state.environs[location] :
    Object.values(state.environs).find(e => e.operatives.some(o => targets.length
      ? targets.includes(o.id) : o.role === defender && o.lane === "mission_stack"));
  const round = typeof ctx["round"] === "number" ? ctx["round"] : 1;
  const mode = (engaging ? data["mode"] : ctx["mode"]) === "firefight" ? "firefight" : "hand_to_hand";
  const objective = (engaging ? data["objective"] : ctx["objective"]) === "capture" ? "capture" : "kill";
  const eliminated = { ...(state.eliminatedOperativesByRole ?? { insurgent: 0, hegemony: 0 }) };
  let ops = [...(env?.operatives ?? [])];
  const participants = (role: Role, selected: string[]) => ops.filter(op =>
    op.role === role && (op.lane === "mission_stack" || op.lane === "military_stack") &&
    (selected.length ? selected.includes(op.id) : role === attacker || op.lane === "mission_stack"));
  const source = ctx["source"] ?? "operatives";
  const livingAttackers = source !== "operatives" ? [] : participants(attacker, ids(ctx["attackerIds"]));
  const attackers = livingAttackers.filter(op => !op.disabledThisPhase);
  const defenders = participants(defender, targets);
  const eligible = defenders.filter(op => !op.disabledThisPhase);
  const requested = action.type === "opcombat.posture" ? data["activeDefenderIds"] :
    action.type === "opcombat.allocateWounds" ? ctx["targetOperativeIds"] : undefined;
  const active = Array.isArray(requested) ? eligible.filter(op => requested.includes(op.id)) : [...eligible];
  if (!active.length && eligible.length) active.push(eligible[0]!);
  const squad = source === "squad";
  const creature = source === "creature" || source === "security_drones"
    ? state.creatures?.find(c => c.id === ctx["creatureId"]) : undefined;
  const residents = source === "hostile_residents"
    ? state.speciesProfiles?.find(s => s.id === ctx["speciesId"]) : undefined;
  const priorWounds = Number(ctx["creatureWounds"] ?? ctx["squadWounds"] ?? 0);
  const combatCaptiveIds = ids(ctx["combatCaptiveIds"]);
  const declarations = (side: "attacker" | "defender", participants: typeof ops) => {
    const prior = ids(ctx[side === "attacker" ? "declaredAttackerItemIds" : "declaredDefenderItemIds"]);
    const declaring = side === "attacker" ? engaging : action.type === "opcombat.posture";
    const submitted = declaring ? ids(data["declaredItemIds"]) : [];
    return [...new Set([...prior, ...submitted])].filter(id =>
      participants.some(op => op.ownedPossessionIds?.includes(id)));
  };
  const events: ForwardModelEvent[] = [];
  const confiscations = { ...state.combatConfiscations };
  const dispose = (id: string, killed = false) => {
    const captive = ops.find(op => op.id === id);
    if (!env || !captive) return;
    const guards = ops.filter(op => op.role === attacker && (op.lane === "mission_stack" || op.lane === "military_stack"));
    const military = env.unitIds.filter(uid => state.units[uid]?.role === attacker);
    const guardedById = ids(ctx["attackerIds"]).find(uid => guards.some(op => op.id === uid) || military.includes(uid))
      ?? guards.map(op => op.id).sort()[0] ?? military[0] ?? null;
    const { ownedPossessionIds, possessionCount, transportId } = captive;
    if (!killed) confiscations[id] = { ownedPossessionIds, possessionCount };
    if (ownedPossessionIds?.length) state = { ...state,
      unavailablePossessionIds: [...new Set([...(state.unavailablePossessionIds ?? []), ...ownedPossessionIds])] };
    const exclusive = transportId && state.transports?.some(t => t.id === transportId && t.exclusivePilotId === id);
    const recipient = transportId && !exclusive ? ops.filter(op => op.id !== id && op.role === captive.role &&
      (op.lane === "mission_stack" || op.lane === "military_stack") && op.transportId === null)
      .map(op => op.id).sort()[0] : undefined;
    // Exclusive ships are removed. A ship left with military is also unavailable for deck draws.
    if (transportId && !recipient && state.transports &&
        (exclusive || env.unitIds.some(uid => state.units[uid]?.role === captive.role))) {
      state = { ...state, transports: state.transports.filter(t => t.id !== transportId) };
    }
    if (killed) {
      eliminated[captive.role]++;
      ops = ops.filter(op => op.id !== id);
    }
    ops = ops.map(op => op.id === id ? { ...op, lane: "prisoner", detected: false, guardedById,
      transportId: null, transportDamaged: false, ownedPossessionIds: ownedPossessionIds === null ? null : [],
      possessionCount: possessionCount === null ? null : 0 } : op.id === recipient ? { ...op, transportId, transportDamaged: !!captive.transportDamaged } : op);
  };
  const declaredItemModes = { ...(ctx["declaredItemModes"] as Record<string, string> | undefined) };
  const requestedModes = data["declaredItemModes"] as Record<string, string> | undefined;
  for (const id of ids(data["declaredItemIds"])) {
    if (requestedModes?.[id] && (engaging ? attackers : defenders).some(op => op.ownedPossessionIds?.includes(id))) {
      declaredItemModes[id] = requestedModes[id];
    }
  }
  const combatModeFor = (id: string) => {
    const modes = state.possessions?.find(p => p.id === id)?.modes.filter(m => m.trigger === "on_character_combat");
    return declaredItemModes[id] ? modes?.find(m => m.id === declaredItemModes[id])
      : modes?.find(m => m.durability.kind !== "single_use") ?? modes?.[0];
  };
  const context = {
    declaredItemModes,
    ...(typeof ctx["groupId"] === "string" && { groupId: ctx["groupId"] }),
    declaredAttackerItemIds: declarations("attacker", attackers),
    declaredDefenderItemIds: declarations("defender", defenders),
    combatCaptiveIds,
    creatureWounds: priorWounds,
    ...(creature && { creatureId: creature.id }),
    ...(residents && { speciesId: residents.id }),
    environId: env?.id, round, mode, objective, source,
    attackerIds: livingAttackers.map(op => op.id), defenderIds: defenders.map(op => op.id),
    breakOffPolicy: creature?.breakOff ?? ctx["breakOffPolicy"] ?? "normal",
  };
  const activated = new Set(ids(ctx["activatedCombatItemIds"]));
  function resolveDurability(cadence: "per_use" | "per_combat") {
    for (const id of new Set([...context.declaredAttackerItemIds, ...context.declaredDefenderItemIds])) {
      if (cadence === "per_use" && activated.has(id)) continue;
      const holder = ops.find(op => op.ownedPossessionIds?.includes(id));
      const item = combatModeFor(id);
      if (!holder || !item) continue;
      if (item.durability.kind === "single_use" && cadence === "per_use") {
        if (!item.durability.returnToDeck) state = { ...state,
          unavailablePossessionIds: [...new Set([...(state.unavailablePossessionIds ?? []), id])] };
        const ownedPossessionIds = holder.ownedPossessionIds!.filter(pid => pid !== id);
        ops = ops.map(op => op !== holder ? op : { ...op, ownedPossessionIds,
          possessionCount: op.possessionCount === null ? null : ownedPossessionIds.length });
        continue;
      }
      if (item.durability.kind !== "breakdown" || item.durability.rollCadence !== cadence) continue;
      activated.add(id);
      const roll = chance.resolve(makeDieRollNode("combat_breakdown_" + id, 6));
      const brokeDown = item.durability.failOn.includes(roll);
      events.push({ kind: "possession.breakdown_roll", data: {
        possessionId: id, modeId: item.id, roll, brokeDown, cadence,
      } });
      if (brokeDown && item.durability.returnToDeck) {
        const ownedPossessionIds = holder.ownedPossessionIds!.filter(pid => pid !== id);
        ops = ops.map(op => op !== holder ? op : { ...op, ownedPossessionIds,
          possessionCount: op.possessionCount === null ? null : ownedPossessionIds.length });
      }
    }
  }
  /** Drop modifiers that end with the round or encounter, then recheck Endurance. */
  function expire(...durations: ("combat_round" | "combat")[]) {
    for (const { id } of [...ops]) {
      const op = ops.find(o => o.id === id);
      const statModifiers = op && unexpiredStatModifiers(op, durations, state.turn, state.phase);
      if (!op || !statModifiers) continue;
      const updated = { ...op, statModifiers };
      ops = ops.map(o => o.id === id ? updated : o);
      if (exceedsEndurance(state, updated)) dispose(id, true);
    }
  }
  function result(kind: string, next: DecisionKind | null = null,
    extra: Record<string, unknown> = {}, role: Role = defender): ForwardStepResult<S> {
    if (!next) {
      resolveDurability("per_combat");
      expire("combat_round", "combat");
    }
    return {
      state: {
        ...state, obsSeq: state.obsSeq + 1, eliminatedOperativesByRole: eliminated,
        ...(state.combatConfiscations || Object.keys(confiscations).length
          ? { combatConfiscations: next ? confiscations : {} } : {}),
        environs: env ? { ...state.environs, [env.id]: { ...state.environs[env.id]!, operatives: ops } } : state.environs,
        hasActiveDecision: next !== null, activeDecisionOwnerRole: role, activeDecisionKind: next,
        activeDecisionOrdinal: next ? (state.activeDecisionOrdinal ?? 0) + 1 : null,
        operativeCombatContext: next ? { ...context, ...extra, activatedCombatItemIds: [...activated] } : null,
      } as S,
      events: [...events, { kind, data: { environId: env?.id, mode, objective, round } }],
      terminal: false, outcome: null,
    };
  }
  if (!env || !defenders.length || data["pass"] === true) return result("opcombat.finished");
  if (action.type === "opcombat.resolveDisabled") {
    const target = defenders.find(op => op.disabledThisPhase);
    if (target) {
      if (data["choice"] === "kill") {
        dispose(target.id, true);
      } else {
        dispose(target.id);
      }
    }
    return result("opcombat.disabledResolved");
  }
  if ((engaging || action.type === "opcombat.posture") && active.length &&
      livingAttackers.length === 1 && livingAttackers[0]!.disabledThisPhase) {
    const disabledOperativeIds = [livingAttackers[0]!.id];
    return result("opcombat.disabled", "opcombat.resolveDisabled",
      { disabledOperativeIds, targetOperativeIds: disabledOperativeIds, attackerIds: context.defenderIds }, defender);
  }
  if (engaging) {
    if (!active.length) return result("opcombat.engaged", "opcombat.resolveDisabled",
      { targetOperativeIds: context.defenderIds }, attacker);
    return result("opcombat.engaged", "opcombat.posture");
  }

  const effectiveStat = (op: typeof ops[number], key: StatKey, combatSide: "attacker" | "defender" = "defender") => {
    const stats: Readonly<Record<string, number | undefined>> = state.operativeStatsById?.[op.id] ?? {};
    const boost = key === "combat" ? (state.combatBoosts ?? []).reduce((n, b) => n + (b.id === op.id ? b.delta : 0), 0) : 0;
    return getEffectiveOperativeStat({ wounds: op.wounds, activeModifiers: [
      ...(op.statModifiers ?? []), { stat: key, delta: boost },
    ] }, (stats[key] ?? (key === "combat" ? 2 : 0)) - boost, key, { combatSide, combatMode: mode });
  };
  const strength = (group: typeof ops) => group.reduce((sum, op) =>
    sum + effectiveStat(op, "combat", "attacker"), 0);
  const roll = (label: string) => chance.resolve(makeDieRollNode("opcombat_" + label + "_" + round, 6));
  let attackerLoss = Number(ctx["attackerLoss"] ?? 0);
  let defenderLoss = Number(ctx["requiredWounds"] ?? 0);
  let captures = Number(ctx["captures"] ?? 0);
  const mil = env.unitIds.reduce((n, id) => n + (state.units[id]?.role === attacker
    ? state.units[id]!.environCombat : 0), 0);
  const leader = ops.some(op => op.role === attacker && op.lane === "military_stack" &&
    !op.disabledThisPhase && effectiveStat(op, "leadership", "attacker") > 0);
  const squadProfile = squad ? lookupSquadProfile(mil, leader) : null;
  const growth = creature?.growth;
  const growthSteps = growth && round >= growth.fromRound
    ? 1 + Math.floor((round - growth.fromRound) / Math.max(1, growth.everyRounds)) : 0;

  if (action.type === "opcombat.posture") {
    // The declared effect still applies to this round if the item breaks.
    const absorption = (items: string[]) => items.reduce((total, id) => total + (activated.has(id) ? 0 :
      combatModeFor(id)?.effects.reduce((sum, e) => sum + (e.kind === "absorb_wounds" ? e.count : 0), 0) ?? 0), 0);
    const absorbedAtt = absorption(context.declaredAttackerItemIds);
    const absorbedDef = absorption(context.declaredDefenderItemIds);
    resolveDurability("per_use");
    const modifiers = (declared: string[], side: "attacker" | "defender") => combatItemModifiers(
      (state.possessions ?? []).filter(def => declared.includes(def.id)).map(def => ({
        combatAlreadyApplied: ops.some(op => op.statModifiers?.some(m => m.stat === "combat" && m.ownedPossessionId === def.id)),
        def: { ...def, modes: def.modes.filter(m => m.trigger === "passive" || m === combatModeFor(def.id)) },
      })), side, mode);
    const att = modifiers(context.declaredAttackerItemIds, "attacker");
    const def = modifiers(context.declaredDefenderItemIds, "defender");
    let power = squadProfile?.combat ?? residents?.combat ?? (strength(attackers) + att.combatBonus);
    if (residents && def.residentsScaleNumerator !== null && def.residentsScaleDenominator) {
      const scaled = power * def.residentsScaleNumerator / def.residentsScaleDenominator;
      power = Math.max(1, def.residentsScaleRounding === "up" ? Math.ceil(scaled) : Math.floor(scaled));
    }
    if (creature?.attackStat === "intelligence" && def.immuneToMentalCreatures) return result("opcombat.finished");
    if (creature) {
      power = creature.combat + growthSteps * (growth?.strength ?? 0);
      if (creature.woundsReduceStrength) {
        power += Math.max(0, priorWounds - (creature.woundsIgnoredForStrength ?? 0)) *
          (creature.strengthDeltaPerWound ?? -1);
      }
      const stat = creature.strengthReducedByGroupStat;
      if (stat) power -= Math.max(0, ...active.map(op => effectiveStat(op, stat)));
    }
    const defense = active.reduce((sum, op) => sum + effectiveStat(op, creature?.attackStat ?? "combat"),
      creature?.attackStat === "intelligence" ? 0 : def.combatBonus);
    const base = creature?.fixedColumn ?? operativeDiffBaseColumn(Math.max(0, power) - defense);
    let col = clampOpcColumn(base - (objective === "capture" ? 2 : 0) +
      (round === 1 && !def.negateCreatureSurprise ? creature?.surpriseShift ?? 0 : 0));
    if ((data["breakOff"] === "all" || data["breakOff"] === "inactive_only") && context.breakOffPolicy !== "never" &&
        !(round === 1 && context.breakOffPolicy === "not_first_round")) {
      const die = roll("break") - (creature?.breakOffModifier ?? 0);
      const thresholds = lookupBreakOffThresholds(col, state.tableOverrides);
      if (die <= thresholds.inactive) context.defenderIds = active.map(op => op.id);
      if (data["breakOff"] === "all") {
        if (die <= thresholds.active) return result("opcombat.disengaged");
        col = clampOpcColumn(col + 1);
      }
    }
    defenderLoss = creature?.autoWoundsPerRound ?? 0;
    for (let i = 0; i < (creature?.attackDicePerRound ?? 1); i++) {
      const attack = lookupOperativeCrtCell(col, roll(i ? "attack2" : "attack"), state.tableOverrides);
      defenderLoss += applyShieldAndMode(attack.defenderWounds, def.woundReductionBeforeFirefight, mode).finalWounds;
      if (objective === "capture" && attack.defenderCapture) captures++;
    }
    if (creature?.defendersCanFightBack !== false) {
      const counter = lookupOperativeCrtCell(col, roll("defense"), state.tableOverrides);
      attackerLoss = applyShieldAndMode(counter.attackerWounds, att.woundReductionBeforeFirefight, mode).finalWounds;
      if (objective === "capture" && counter.attackerCapture) captures++;
    }
    defenderLoss = Math.max(0, defenderLoss - absorbedDef);
    attackerLoss = Math.max(0, attackerLoss - absorbedAtt);
    if (active.length > 1 && defenderLoss > 0) {
      return result("opcombat.rolled", "opcombat.allocateWounds", {
        requiredWounds: defenderLoss, targetOperativeIds: active.map(op => op.id), attackerLoss, captures,
      });
    }
  }
  const allocations = data["allocations"] as Record<string, number> | undefined;
  const wounds = new Map<string, number>();
  for (const [i, op] of [...attackers].sort((a, b) => compareOrdinal(a.id, b.id)).entries()) {
    if (!squad) wounds.set(op.id, Math.floor(attackerLoss / attackers.length) + Number(i < attackerLoss % attackers.length));
  }
  for (const op of active) wounds.set(op.id, allocations?.[op.id] ?? (active.length === 1 ? defenderLoss : 0));
  for (const [id, count] of wounds) {
    const op = ops.find(o => o.id === id);
    if (op && op.wounds + count >= getEffectiveOperativeStat(
      { wounds: op.wounds, activeModifiers: op.statModifiers ?? [] },
      state.operativeStatsById?.[id]?.endurance ?? 3, "endurance")) dispose(id, true);
  }
  if (creature?.selfWoundColumn !== undefined) {
    attackerLoss += lookupOperativeCrtCell(creature.selfWoundColumn, roll("self"), state.tableOverrides).attackerWounds;
  }
  const endurance = creature ? creature.endurance + growthSteps * (growth?.endurance ?? 0)
    : squadProfile?.endurance ?? residents?.endurance;
  const alive = endurance !== undefined ? priorWounds + attackerLoss < endurance :
    livingAttackers.some(a => ops.some(op => op.id === a.id));
  const pool = active.filter(a => ops.some(op => op.id === a.id));
  const captured = new Set<string>();
  while (alive && captures > 0 && pool.length) {
    const index = pool.length === 1 ? 0 : chance.resolve(makeDieRollNode("opcombat_capture_" + captures, pool.length)) - 1;
    captured.add(pool.splice(index, 1)[0]!.id);
    captures--;
  }
  ops = ops.map(op => {
    if (!alive && op.role === defender && op.lane === "prisoner" && combatCaptiveIds.includes(op.id)) {
      const restored = confiscations[op.id]?.ownedPossessionIds;
      if (restored?.length) state = { ...state, unavailablePossessionIds:
        (state.unavailablePossessionIds ?? []).filter(id => !restored.includes(id)) };
      return { ...op, ...confiscations[op.id], lane: "mission_stack" as const, guardedById: null };
    }
    if (!wounds.has(op.id)) return op;
    return { ...op, wounds: op.wounds + wounds.get(op.id)! };
  });
  for (const id of captured) dispose(id);

  // Settle round effects after casualties, even when the round limit ends the encounter.
  const effects = alive ? creature?.onSurvivesRound?.find(h => h.round === round)?.effects : creature?.onDefeated;
  if (effects?.length) {
    const group = env.missionGroups.find(g => g.role === defender && !g.aborted &&
      (ctx["groupId"] ? g.id === ctx["groupId"] : g.memberIds.some(id => context.defenderIds.includes(id))));
    if (group) {
      const area = { ...env, operatives: ops };
      state = applyMissionEffects<S>({ ...state, eliminatedOperativesByRole: eliminated,
        environs: { ...state.environs, [env.id]: area } }, area, group, effects, chance, events, step,
        state.pendingMissionCard ?? "");
      ops = [...state.environs[env.id]!.operatives];
      Object.assign(eliminated, state.eliminatedOperativesByRole);
    }
  }
  expire("combat_round");
  const survivors = participants(defender, context.defenderIds);
  if (!alive || !survivors.length || (creature?.maxRounds !== undefined && round >= creature.maxRounds)) return result("opcombat.finished");
  if (survivors.length === 1 && survivors[0]!.disabledThisPhase) {
    const disabledOperativeIds = [survivors[0]!.id];
    return result("opcombat.roundResolved", "opcombat.resolveDisabled",
      { disabledOperativeIds, defenderIds: disabledOperativeIds, combatCaptiveIds: [...combatCaptiveIds, ...captured] }, attacker);
  }
  const nextRound = result("opcombat.roundResolved", "opcombat.posture", {
    combatCaptiveIds: [...combatCaptiveIds, ...captured],
    creatureWounds: endurance !== undefined ? priorWounds + attackerLoss : 0,
    round: round + 1, defenderIds: survivors.map(op => op.id),
    attackerIds: livingAttackers.filter(a => ops.some(op => op.id === a.id)).map(op => op.id),
  });
  if (defender !== "insurgent") return nextRound;
  return { ...nextRound, state: { ...nextRound.state, activeDecisionKind: "item.respond",
    itemResponseContext: { ...nextRound.state.operativeCombatContext,
      trigger: "on_activated_use", triggerKey: "combat:round_gt_1" },
    operativeCombatContext: null } };
}
