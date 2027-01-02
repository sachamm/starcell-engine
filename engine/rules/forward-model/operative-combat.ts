import { getEffectiveOperativeStat } from "../../core/operative-stats.js";
import type { StatKey } from "../../core/campaign.js";
import { compareOrdinal } from "../../core/canonical.js";
import { applyMissionEffects, exceedsEndurance, unexpiredStatModifiers } from "./mission-event.js";
import { orderedOperatives, orderedUnitIds, setInoperative, stripPossession } from "./mission-event.js";
import { resolveProvincePossessionDurability } from "../queries/possessions.js";
import { resolveCreatureMaxGroupStat } from "../queries/province-queries.js";
import { lookupUnitSquadProfile } from "../queries/tables/squad.js";
import { computeEffectiveCreatureCombatBigInt, operativeDiffBaseColumnBigInt, scaleResidentCombatBigInt } from "../queries/tables.js";
import { evaluateObservedCondition } from "../../core/observed-conditions.js";
import type { PossessionDef } from "../../core/campaign.js";
import type { Role } from "../../core/ids.js";
import type { DecisionKind } from "../../core/decisions.js";
import { applyShieldAndMode, clampOpcColumn, lookupSquadProfile, operativeDiffBaseColumn } from "../queries/tables.js";
import { lookupBreakOffThresholds, lookupOperativeCrtCell } from "../tables/operative-crt.js";
import { makeDieRollNode, makeUniformDiscreteNode } from "./chance.js";
import type { ActionPayload, ChanceSource, ForwardModelEvent, ForwardStepResult, RulesState } from "./types.js";

function combatItemModifiers(items: readonly { def: PossessionDef; combatAlreadyApplied: boolean }[],
  side: "attacker" | "defender", mode: "hand_to_hand" | "firefight") {
  let combatBonus = 0, woundReductionBeforeFirefight = 0;
  let residentsScaleNumerator: number | null = null, residentsScaleDenominator: number | null = null;
  let residentsScaleRounding: "up" | "down" = "down";
  let negateCreatureSurprise = false, immuneToMentalCreatures = false;
  for (const { def, combatAlreadyApplied } of items) for (const m of def.modes) for (const e of m.effects) {
    if (e.kind === "modify_stat") {
      if (e.combatSide && e.combatSide !== "any" && e.combatSide !== side) continue;
      if (e.combatModeFilter && e.combatModeFilter !== "any" && e.combatModeFilter !== mode) continue;
      if (e.stat === "combat" && !combatAlreadyApplied) combatBonus += e.delta;
      if (e.stat === "wound_reduction") woundReductionBeforeFirefight += e.delta;
    } else if (e.kind === "scale_stat") {
      residentsScaleNumerator = e.numerator;
      residentsScaleDenominator = e.denominator;
      residentsScaleRounding = e.rounding;
    } else if (e.kind === "override_rule_flag") {
      negateCreatureSurprise ||= e.flag === "negate_creature_surprise";
      immuneToMentalCreatures ||= e.flag === "immune_to_mental_creatures";
    }
  }
  return { combatBonus, woundReductionBeforeFirefight, residentsScaleNumerator, residentsScaleDenominator,
    residentsScaleRounding, negateCreatureSurprise, immuneToMentalCreatures };
}

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** Resume an encounter from the deciding seat's projected prompt. Keep rolls
 * and participant lists in the simulation until the round has been settled. */
export function stepOperativeCombat<S extends RulesState>(
  state: S, action: ActionPayload, chance: ChanceSource, step: typeof import("./step.js").step,
): ForwardStepResult<S> {
  const province = state.tier === "province";
  const data = action.data ?? {};
  const continuation = province ? state.province?.operativeCombatContinuation : undefined;
  const ctx: Readonly<Record<string, unknown>> = continuation ? {
    ...continuation, mode: continuation.weaponMode, defenderIds: [...continuation.activeDefenderIds, ...continuation.inactiveDefenderIds],
    ...state.operativeCombatContext,
  } : state.operativeCombatContext ?? {};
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
  const sovereigns = new Map((province ? state.province?.sovereigns ?? [] : [])
    .filter(s => s.activated && !s.capturedOrRemoved && !s.assassinated && s.activeRole &&
      (s.environId ?? s.homeEnvironId) === env?.id).map(s => [s.sovereignId, s]));
  const removedSovereigns = new Set<string>();
  const manifest = new Map(state.sovereignDefs?.map((s, i) => [s.id, i]));
  const ordered = (participants: typeof ops) => province ? [
    ...orderedOperatives(state, participants.filter(o => !sovereigns.has(o.id))),
    ...participants.filter(o => sovereigns.has(o.id)),
  ] : participants;
  for (const s of [...sovereigns.values()].sort((a, b) =>
    (manifest.get(a.sovereignId) ?? Infinity) - (manifest.get(b.sovereignId) ?? Infinity))) {
    if (!env || (!targets.includes(s.sovereignId) && !ids(ctx["attackerIds"]).includes(s.sovereignId))) continue;
    ops.push({ id: s.sovereignId, role: s.activeRole!, environId: env!.id, lane: "mission_stack",
      wounds: s.wounds ?? 0, detected: false, actedThisTurn: false, disabledThisPhase: false,
      ownedPossessionIds: [], possessionCount: 0, transportId: null, guardedById: null });
  }
  const participants = (role: Role, selected: string[]) => ordered(ops).filter(op =>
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
      (!province || !state.province?.inoperativePossessionIds?.includes(id)) &&
      participants.some(op => op.ownedPossessionIds?.includes(id)));
  };
  const events: ForwardModelEvent[] = [];
  const confiscations = { ...state.combatConfiscations };
  const dispose = (id: string, killed = false) => {
    const captive = ops.find(op => op.id === id);
    if (!env || !captive) return;
    if (sovereigns.has(id)) {
      removedSovereigns.add(id);
      ops = ops.filter(o => o.id !== id);
      return;
    }
    const guards = ops.filter(op => op.role === attacker && (op.lane === "mission_stack" || op.lane === "military_stack"));
    const military = env.unitIds.filter(uid => state.units[uid]?.role === attacker);
    const first = (candidates: typeof ops) => province ? ordered(candidates)[0]?.id : candidates.map(o => o.id).sort()[0];
    const guardedById = province ? first(guards.filter(o => ids(ctx["attackerIds"]).includes(o.id))) ??
      first(guards) ?? orderedUnitIds(state, military)[0] ?? null : ids(ctx["attackerIds"]).find(uid => guards.some(op => op.id === uid) || military.includes(uid))
      ?? guards.map(op => op.id).sort()[0] ?? military[0] ?? null;
    const { ownedPossessionIds, possessionCount, transportId } = captive;
    if (!killed) confiscations[id] = { ownedPossessionIds, possessionCount, ...(province && {
      ownerMetadata: Object.fromEntries((ownedPossessionIds ?? []).map(pid => [pid, {
        inoperative: state.province?.inoperativePossessionIds?.includes(pid) ?? false,
        usedThisPhaseCount: captive.possessionModeUsesThisPhase?.[pid] ?? {},
      }])),
    }) };
    if (province) for (const pid of ownedPossessionIds ?? []) state = setInoperative(state, pid, false);
    if (ownedPossessionIds?.length) state = { ...state,
      unavailablePossessionIds: [...new Set([...(state.unavailablePossessionIds ?? []), ...ownedPossessionIds])] };
    const exclusive = transportId && state.transports?.some(t => t.id === transportId && t.exclusivePilotId === id);
    const recipient = transportId && !exclusive ? first(ops.filter(op => op.id !== id && op.role === captive.role &&
      (op.lane === "mission_stack" || op.lane === "military_stack") && op.transportId === null)) : undefined;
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
      ...(province && { possessionModeUsesThisPhase: {}, statModifiers: op.statModifiers?.filter(m => !m.ownedPossessionId) ?? [] }),
      transportId: null, transportDamaged: false, ownedPossessionIds: ownedPossessionIds === null ? null : [],
      possessionCount: possessionCount === null ? null : 0 } : op.id === recipient ? { ...op, transportId, transportDamaged: !!captive.transportDamaged } : op);
  };
  const declaredItemModes = { ...(ctx["declaredItemModes"] as Record<string, string> | undefined) };
  const requestedModes = data["declaredItemModes"] as Record<string, string> | undefined;
  for (const id of ids(data["declaredItemIds"])) {
    if ((!province || !declaredItemModes[id]) && requestedModes?.[id] && (engaging ? attackers : defenders).some(op => op.ownedPossessionIds?.includes(id))) {
      declaredItemModes[id] = requestedModes[id];
    }
  }
  const combatModeFor = (id: string) => {
    const holder = ops.find(o => o.ownedPossessionIds?.includes(id));
    const modes = state.possessions?.find(p => p.id === id)?.modes.filter(m => {
      if (!province) return m.trigger === "on_character_combat";
      if (m.trigger !== "on_character_combat" && m.trigger !== "passive") return false;
      if (declaredItemModes[id] && activated.has(id)) return true;
      const uses = holder?.possessionModeUsesThisPhase?.[id]?.[m.id] ?? 0;
      if ("usesPerPhase" in m.durability && typeof m.durability.usesPerPhase === "number" && uses >= m.durability.usesPerPhase) return false;
      const planet = env && state.planets[env.planetId];
      return !m.when || evaluateObservedCondition(m.when, { role: holder?.role ?? owner,
        friendlyCamp: env?.hasInsurgentCamp ?? false, loyalty: (planet?.loyalty ?? null) as -2 | -1 | 0 | 1 | 2 | null,
        members: holder ? [{ stats: state.operativeStatsById?.[holder.id] ?? {} }] : [] }) === true;
    });
    return declaredItemModes[id] ? modes?.find(m => m.id === declaredItemModes[id])
      : modes?.find(m => m.durability.kind !== "single_use") ?? modes?.[0];
  };
  const context = {
    declaredItemModes,
    ...(province && { combatScopeId: ctx["combatScopeId"], resolvedSquadProfile: ctx["resolvedSquadProfile"],
      consecutiveNonProgressRounds: Number(ctx["consecutiveNonProgressRounds"] ?? state.province?.consecutiveNonProgressRounds ?? 0),
      frozenParticipantBonuses: ctx["frozenParticipantBonuses"] ?? state.province?.frozenParticipantBonuses ?? [] }),
    ...(typeof ctx["groupId"] === "string" && { groupId: ctx["groupId"] }),
    declaredAttackerItemIds: declarations("attacker", attackers),
    declaredDefenderItemIds: declarations("defender", province ? active : defenders),
    combatCaptiveIds,
    creatureWounds: priorWounds,
    ...(creature && { creatureId: creature.id }),
    ...(residents && { speciesId: residents.id }),
    environId: env?.id, round, mode, objective, source,
    attackerIds: province && squad ? ids(ctx["attackerIds"]) : livingAttackers.map(op => op.id), defenderIds: defenders.map(op => op.id),
    breakOffPolicy: creature?.breakOff ?? ctx["breakOffPolicy"] ?? "normal",
  };
  const activated = new Set(ids(ctx["activatedCombatItemIds"]));
  type Frozen = NonNullable<NonNullable<RulesState["province"]>["frozenParticipantBonuses"]>[number];
  let frozen = ((context.frozenParticipantBonuses ?? []) as readonly Frozen[]).filter(b => b.expiresAfterRound >= round);
  let nonProgress = context.consecutiveNonProgressRounds ?? 0;
  if (province) {
    for (const id of [...context.declaredAttackerItemIds, ...context.declaredDefenderItemIds]) {
      const item = combatModeFor(id);
      if (item) declaredItemModes[id] = item.id;
    }
  }
  function freezeBonuses() {
    for (const def of state.possessions ?? []) {
      const side = context.declaredAttackerItemIds.includes(def.id) ? "attacker" :
        context.declaredDefenderItemIds.includes(def.id) ? "defender" : null;
      if (!side || activated.has(def.id)) continue;
      const item = combatModeFor(def.id);
      const group = side === "attacker" ? attackers : active;
      const holder = group.find(op => op.ownedPossessionIds?.includes(def.id));
      if (!item || !holder) continue;
      const attackStat = side === "defender" ? creature?.attackStat ?? "combat" : "combat";
      for (const effect of item.effects) {
        if (effect.kind !== "modify_stat" || effect.stat === "owner_choice" ||
            (effect.combatSide && effect.combatSide !== "any" && effect.combatSide !== side) ||
            (effect.combatModeFilter && effect.combatModeFilter !== "any" && effect.combatModeFilter !== mode)) continue;
        if (effect.stat !== attackStat && effect.stat !== "endurance" && effect.stat !== creature?.strengthReducedByGroupStat) continue;
        frozen.push({ side, participantId: holder.id, attackStatDelta: effect.stat === attackStat ? effect.delta : 0,
          enduranceDelta: effect.stat === "endurance" ? effect.delta : 0,
          groupStatDelta: effect.stat === creature?.strengthReducedByGroupStat ? effect.delta : 0,
          expiresAfterRound: item.durability.kind === "single_use" ? round : 200 });
      }
    }
  }
  function settleItem(id: string, item: PossessionDef["modes"][number], broke: boolean) {
    const def = state.possessions!.find(p => p.id === id)!;
    const outcome = resolveProvincePossessionDurability(def, item.durability, broke);
    state = setInoperative(state, id, outcome.inoperative);
    if (outcome.zone === "owned") return;
    const unavailable = new Set(state.unavailablePossessionIds);
    if (outcome.zone === "removed") unavailable.add(id);
    else unavailable.delete(id);
    state = { ...state, unavailablePossessionIds: [...unavailable] };
    ops = ops.map(op => op.ownedPossessionIds?.includes(id) ? stripPossession(op, id) : op);
  }
  function restoreCaptive(op: typeof ops[number]): typeof ops[number] {
    const entry = confiscations[op.id];
    const restored = entry?.ownedPossessionIds;
    if (restored?.length) state = { ...state, unavailablePossessionIds:
      (state.unavailablePossessionIds ?? []).filter(id => !restored.includes(id)) };
    const uses = { ...op.possessionModeUsesThisPhase };
    for (const [id, info] of Object.entries(entry?.ownerMetadata ?? {})) {
      state = setInoperative(state, id, info.inoperative);
      uses[id] = info.usedThisPhaseCount;
    }
    return { ...op, ...(entry && { ownedPossessionIds: entry.ownedPossessionIds, possessionCount: entry.possessionCount }),
      ...(entry?.ownerMetadata && { possessionModeUsesThisPhase: uses }), lane: "mission_stack", guardedById: null };
  }
  function recheckEndurance(ending: boolean) {
    const expired = frozen.filter(b => ending || b.expiresAfterRound <= round);
    frozen = ending ? [] : frozen.filter(b => b.expiresAfterRound > round);
    for (const { participantId, enduranceDelta, side } of expired) {
      if (!enduranceDelta) continue;
      const op = ops.find(o => o.id === participantId);
      if (!op || op.lane === "prisoner") continue;
      const def = state.sovereignDefs?.find(s => s.id === participantId);
      const base = getEffectiveOperativeStat({ wounds: op.wounds, activeModifiers: op.statModifiers ?? [] },
        def?.endurance ?? state.operativeStatsById?.[participantId]?.endurance ?? 3, "endurance",
        { combatSide: side, combatMode: mode });
      if (op.wounds >= base + frozen.reduce((n, b) => n + (b.participantId === participantId ? b.enduranceDelta : 0), 0)) {
        dispose(participantId, true);
      }
    }
  }
  function resolveDurability(cadence: "per_use" | "per_combat") {
    const candidates = new Set([...context.declaredAttackerItemIds, ...context.declaredDefenderItemIds]);
    if (province && cadence === "per_combat") for (const id of activated) candidates.add(id);
    const sequence = province ? state.possessions?.map(p => p.id).filter(id => candidates.has(id)) ?? [] : candidates;
    for (const id of sequence) {
      if (cadence === "per_use" && activated.has(id)) continue;
      const holder = ops.find(op => op.ownedPossessionIds?.includes(id));
      const item = combatModeFor(id);
      if (!holder || !item) continue;
      if (province && cadence === "per_use") {
        activated.add(id);
        const uses = holder.possessionModeUsesThisPhase?.[id] ?? {};
        ops = ops.map(o => o !== holder ? o : { ...o, possessionModeUsesThisPhase: {
          ...o.possessionModeUsesThisPhase, [id]: { ...uses, [item.id]: (uses[item.id] ?? 0) + 1 },
        } });
        if (item.durability.kind === "single_use") {
          settleItem(id, item, false);
          continue;
        }
      }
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
      if (province && brokeDown) settleItem(id, item, true);
      else if (brokeDown && item.durability.returnToDeck) {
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
      if (province) {
        recheckEndurance(true);
        if (source === "operatives" && livingAttackers.length && !participants(attacker, context.attackerIds).length) {
          ops = ops.map(o => o.lane === "prisoner" && confiscations[o.id] ? restoreCaptive(o) : o);
        }
      }
    }
    if (province && state.province) {
      const scope = ctx["combatScopeId"] ?? state.province.operativeCombatContinuation?.combatScopeId;
      if (!next && scope) {
        const units = { ...state.units };
        for (const unit of Object.values(units)) if (unit.revealedThroughCombatScopeId === scope) {
          const { revealedThroughCombatScopeId: _scope, ...rest } = unit;
          units[unit.id] = { ...rest, revealed: !!(rest.revealedThroughTurn || rest.revealedThroughSearchScopeId ||
            rest.revealedThroughHyperjumpTransitId || !rest.mobile) };
        }
        state = { ...state, units };
      }
      state = { ...state, province: { ...state.province, consecutiveNonProgressRounds: next ? nonProgress : 0,
        frozenParticipantBonuses: next ? frozen : [], ...(!next && { operativeCombatContinuation: null }),
        sovereigns: state.province!.sovereigns.map(s => {
          if (removedSovereigns.has(s.sovereignId)) return { ...s, capturedOrRemoved: true, activated: false,
            activeRole: null, environId: null, attachedMilitaryUnitId: null };
          const participant = ops.find(op => op.id === s.sovereignId);
          return participant ? { ...s, wounds: participant.wounds } : s;
        }) } };
    }
    return {
      state: {
        ...state, obsSeq: state.obsSeq + 1, eliminatedOperativesByRole: eliminated,
        ...(state.combatConfiscations || Object.keys(confiscations).length
          ? { combatConfiscations: next ? confiscations : {} } : {}),
        environs: env ? { ...state.environs, [env.id]: { ...state.environs[env.id]!, operatives: province ? ops.filter(o => !sovereigns.has(o.id)) : ops } } : state.environs,
        hasActiveDecision: next !== null, activeDecisionOwnerRole: role, activeDecisionKind: next,
        activeDecisionOrdinal: next ? (state.activeDecisionOrdinal ?? 0) + 1 : null,
        operativeCombatContext: next ? { ...context, ...extra,
          ...(province && { consecutiveNonProgressRounds: nonProgress, frozenParticipantBonuses: frozen }),
          activatedCombatItemIds: [...activated] } : null,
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
    if (province && ctx["disabledAttacker"] === true) ops = ops.map(o =>
      combatCaptiveIds.includes(o.id) && o.lane === "prisoner" ? restoreCaptive(o) : o);
    return result("opcombat.disabledResolved");
  }
  if ((engaging || action.type === "opcombat.posture") && active.length &&
      livingAttackers.length === 1 && livingAttackers[0]!.disabledThisPhase) {
    const disabledOperativeIds = [livingAttackers[0]!.id];
    return result("opcombat.disabled", "opcombat.resolveDisabled",
      { disabledOperativeIds, targetOperativeIds: disabledOperativeIds, attackerIds: context.defenderIds, ...(province && { disabledAttacker: true }) }, defender);
  }
  if (engaging) {
    if (!active.length) return result("opcombat.engaged", "opcombat.resolveDisabled",
      { targetOperativeIds: context.defenderIds }, attacker);
    return result("opcombat.engaged", "opcombat.posture");
  }

  const effectiveStat = (op: typeof ops[number], key: StatKey, combatSide: "attacker" | "defender" = "defender") => {
    const sovereign = sovereigns.has(op.id) && state.sovereignDefs?.find(s => s.id === op.id);
    const stats: Readonly<Record<string, number | undefined>> = sovereign ? {
      combat: sovereign.combat ?? 0, endurance: sovereign.endurance ?? 1, intelligence: 0,
      diplomacy: sovereign.diplomacy ?? 0, leadership: sovereign.groundLeadership ?? 0,
    } : state.operativeStatsById?.[op.id] ?? {};
    const boost = key === "combat" ? (state.combatBoosts ?? []).reduce((n, b) => n + (b.id === op.id ? b.delta : 0), 0) : 0;
    return getEffectiveOperativeStat({ wounds: op.wounds, activeModifiers: [
      ...(op.statModifiers ?? []).filter(m => !province || !m.ownedPossessionId ||
        (!state.province?.inoperativePossessionIds?.includes(m.ownedPossessionId) && !declaredItemModes[m.ownedPossessionId])),
      { stat: key, delta: boost },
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
  let squadProfile = squad ? lookupSquadProfile(mil, leader, province ? state.tableOverrides : undefined) : null;
  if (province && squad) {
    const resolved = ctx["resolvedSquadProfile"] as typeof squadProfile | undefined;
    if (resolved) squadProfile = resolved;
    else if (state.variantFlags.unitDependentSquadGeneration) {
      const candidates = orderedUnitIds(state, env.unitIds).map(id => state.units[id]!).filter(u =>
        u.role === attacker && u.unitClass !== "specialist_ambush" && u.status !== "loaded_cargo" && u.environCombat > 0)
        .map(u => ({ u, profile: lookupUnitSquadProfile(u.environCombat, u.spaceCombat ?? 0, leader) ??
          lookupSquadProfile(u.environCombat, leader, state.tableOverrides) }));
      candidates.sort((a, b) => b.profile.combat - a.profile.combat || b.profile.endurance - a.profile.endurance ||
        b.u.environCombat - a.u.environCombat);
      if (!candidates.length) return result("opcombat.finished");
      squadProfile = candidates[0]!.profile;
    }
    context.resolvedSquadProfile = squadProfile;
  }
  const growth = creature?.growth;
  const growthSteps = growth && round >= growth.fromRound
    ? 1 + Math.floor((round - growth.fromRound) / Math.max(1, growth.everyRounds)) : 0;

  if (action.type === "opcombat.posture") {
    // The declared effect still applies to this round if the item breaks.
    const absorption = (items: string[]) => items.reduce((total, id) => total + (activated.has(id) ? 0 :
      combatModeFor(id)?.effects.reduce((sum, e) => sum + (e.kind === "absorb_wounds" ? e.count : 0), 0) ?? 0), 0);
    const absorbedAtt = absorption(context.declaredAttackerItemIds);
    const absorbedDef = absorption(context.declaredDefenderItemIds);
    if (province) freezeBonuses();
    else resolveDurability("per_use");
    const modifiers = (declared: string[], side: "attacker" | "defender") => combatItemModifiers(
      (state.possessions ?? []).filter(def => declared.includes(def.id)).map(def => ({
        combatAlreadyApplied: ops.some(op => op.statModifiers?.some(m => m.stat === "combat" && m.ownedPossessionId === def.id)),
        def: { ...def, modes: def.modes.filter(m => (!province && m.trigger === "passive") || m === combatModeFor(def.id)) },
      })), side, mode);
    const att = modifiers(context.declaredAttackerItemIds, "attacker");
    const def = modifiers(context.declaredDefenderItemIds, "defender");
    if (province) resolveDurability("per_use");
    let power = squadProfile?.combat ?? residents?.combat ?? (strength(attackers) + att.combatBonus);
    if (!province && residents && def.residentsScaleNumerator !== null && def.residentsScaleDenominator) {
      const scaled = power * def.residentsScaleNumerator / def.residentsScaleDenominator;
      power = Math.max(1, def.residentsScaleRounding === "up" ? Math.ceil(scaled) : Math.floor(scaled));
    }
    if (creature?.attackStat === "intelligence" && def.immuneToMentalCreatures) return result("opcombat.finished");
    if (creature && !province) {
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
    function provinceBaseColumn() {
      const strengthOf = (group: typeof ops, side: "attacker" | "defender", key: StatKey) =>
        group.reduce((sum, o) => sum + BigInt(effectiveStat(o, key, side)), 0n) +
        frozen.reduce((sum, b) => b.side === side && group.some(o => o.id === b.participantId)
          ? sum + BigInt(b.attackStatDelta) : sum, 0n);
      let attack = squadProfile ? BigInt(squadProfile.combat) : strengthOf(attackers, "attacker", "combat");
      if (residents) attack = def.residentsScaleNumerator !== null && def.residentsScaleDenominator
        ? scaleResidentCombatBigInt(residents.combat, def.residentsScaleNumerator, def.residentsScaleDenominator,
          def.residentsScaleRounding) : BigInt(residents.combat);
      if (creature) {
        const key = creature.strengthReducedByGroupStat;
        const max = key ? Math.max(0, ...active.map(o => {
          const characterDef = state.characters?.find(c => c.id === (o.characterDefId ?? o.id));
          const stat = characterDef && resolveCreatureMaxGroupStat(key, [{
            id: o.id, wounds: o.wounds, characterDef,
            statModifiers: (o.statModifiers ?? []).filter(m => !m.ownedPossessionId ||
              (!declaredItemModes[m.ownedPossessionId] && !state.province?.inoperativePossessionIds?.includes(m.ownedPossessionId))),
          }], { tier: "province", role: defender, combatMode: mode, conditionContext: {
            friendlyCamp: env?.hasInsurgentCamp ?? false, members: [{ stats: state.operativeStatsById?.[o.id] ?? {} }],
          } });
          const base = stat ? stat.exact ? stat.maxStat : stat.minStat : effectiveStat(o, key);
          return base + frozen.reduce((sum, b) => sum + (b.participantId === o.id ? b.groupStatDelta : 0), 0);
        })) : 0;
        attack = computeEffectiveCreatureCombatBigInt(creature, round, priorWounds, max);
      }
      return operativeDiffBaseColumnBigInt(attack - strengthOf(active, "defender", creature?.attackStat ?? "combat"));
    }
    const base = creature?.fixedColumn ?? (province ? provinceBaseColumn() : operativeDiffBaseColumn(Math.max(0, power) - defense));
    const shifted = base - (objective === "capture" ? 2 : 0) +
      (round === 1 && !def.negateCreatureSurprise ? creature?.surpriseShift ?? 0 : 0);
    let col = clampOpcColumn(shifted);
    if ((data["breakOff"] === "all" || data["breakOff"] === "inactive_only") && context.breakOffPolicy !== "never" &&
        !(round === 1 && context.breakOffPolicy === "not_first_round")) {
      const die = roll("break") - (creature?.breakOffModifier ?? 0);
      const thresholds = lookupBreakOffThresholds(col, state.tableOverrides);
      if (die <= thresholds.inactive) context.defenderIds = active.map(op => op.id);
      if (data["breakOff"] === "all") {
        if (die <= thresholds.active) {
          const inactive = defenders.filter(o => !active.includes(o));
          if (!province || die <= thresholds.inactive || !inactive.length) return result("opcombat.disengaged");
          context.defenderIds = inactive.map(o => o.id);
          active.splice(0);
        } else col = clampOpcColumn((province ? shifted : col) + 1);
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
  const recipients = province ? attackers : [...attackers].sort((a, b) => compareOrdinal(a.id, b.id));
  for (const [i, op] of recipients.entries()) {
    if (!squad) wounds.set(op.id, Math.floor(attackerLoss / attackers.length) + Number(i < attackerLoss % attackers.length));
  }
  for (const op of active) wounds.set(op.id, allocations?.[op.id] ?? (active.length === 1 ? defenderLoss : 0));
  for (const [id, count] of wounds) {
    const op = ops.find(o => o.id === id);
    if (province && op) {
      const endurance = effectiveStat(op, "endurance", op.role === attacker ? "attacker" : "defender") +
        frozen.reduce((n, b) => n + (b.participantId === id ? b.enduranceDelta : 0), 0);
      if (op.wounds + count >= (state.operativeStatsById?.[id] || sovereigns.has(id) ? endurance : 3)) dispose(id, true);
      continue;
    }
    if (op && op.wounds + count >= getEffectiveOperativeStat(
      { wounds: op.wounds, activeModifiers: op.statModifiers ?? [] },
      state.operativeStatsById?.[id]?.endurance ?? 3, "endurance")) dispose(id, true);
  }
  if (creature?.selfWoundColumn !== undefined) {
    attackerLoss += lookupOperativeCrtCell(creature.selfWoundColumn, roll("self"), state.tableOverrides).attackerWounds;
  }
  const endurance = creature ? creature.endurance + growthSteps * (growth?.endurance ?? 0)
    : squadProfile?.endurance ?? residents?.endurance;
  let alive = endurance !== undefined ? priorWounds + attackerLoss < endurance :
    livingAttackers.some(a => ops.some(op => op.id === a.id));
  const pool = active.filter(a => ops.some(op => op.id === a.id));
  const captured = new Set<string>();
  while (alive && captures > 0 && pool.length) {
    const index = province ? chance.resolve(makeUniformDiscreteNode("opcombat_capture_" + captures, pool.map((_, i) => i)))
      : pool.length === 1 ? 0 : chance.resolve(makeDieRollNode("opcombat_capture_" + captures, pool.length)) - 1;
    captured.add(pool.splice(index, 1)[0]!.id);
    captures--;
  }
  ops = ops.map(op => {
    if (!alive && op.role === defender && op.lane === "prisoner" && combatCaptiveIds.includes(op.id)) {
      return restoreCaptive(op);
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
  if (province) {
    recheckEndurance(false);
    if (source === "operatives" && !participants(attacker, context.attackerIds).length) {
      alive = false;
      ops = ops.map(o => o.lane === "prisoner" && (combatCaptiveIds.includes(o.id) || captured.has(o.id)) ? restoreCaptive(o) : o);
    }
    nonProgress = attackerLoss || defenderLoss || captured.size || context.defenderIds.length < defenders.length ? 0 : nonProgress + 1;
    if (round >= 200 || nonProgress >= 100) return result("opcombat.finished");
  }
  const survivors = participants(defender, context.defenderIds);
  if (!alive || !survivors.length || (creature?.maxRounds !== undefined && round >= creature.maxRounds)) return result("opcombat.finished");
  if (survivors.length === 1 && survivors[0]!.disabledThisPhase) {
    const disabledOperativeIds = [survivors[0]!.id];
    return result("opcombat.roundResolved", "opcombat.resolveDisabled",
      { disabledOperativeIds, defenderIds: disabledOperativeIds, combatCaptiveIds: [...combatCaptiveIds, ...captured] }, attacker);
  }
  if (province && source === "operatives") {
    const remaining = participants(attacker, context.attackerIds);
    if (remaining.length === 1 && remaining[0]!.disabledThisPhase) {
      return result("opcombat.roundResolved", "opcombat.resolveDisabled", {
        disabledAttacker: true, disabledOperativeIds: [remaining[0]!.id], attackerIds: survivors.map(o => o.id),
        combatCaptiveIds: [...combatCaptiveIds, ...captured],
      }, defender);
    }
  }
  const nextRound = result("opcombat.roundResolved", "opcombat.posture", {
    combatCaptiveIds: [...combatCaptiveIds, ...captured],
    creatureWounds: endurance !== undefined ? priorWounds + attackerLoss : 0,
    round: round + 1, defenderIds: survivors.map(op => op.id),
    attackerIds: province && squad ? context.attackerIds : livingAttackers.filter(a => ops.some(op => op.id === a.id)).map(op => op.id),
  });
  if (defender !== "insurgent" || (province &&
    state.province?.itemRespondOptOutsByRole?.[defender]?.includes("combat:round_gt_1"))) return nextRound;
  return { ...nextRound, state: { ...nextRound.state, activeDecisionKind: "item.respond",
    itemResponseContext: { ...nextRound.state.operativeCombatContext,
      trigger: "on_activated_use", triggerKey: "combat:round_gt_1" },
    operativeCombatContext: null } };
}
