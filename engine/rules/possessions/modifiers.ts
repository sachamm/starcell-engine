import { combatItemModifiers } from "./combat-modifiers.js";
import type { CombatMode, MissionCode, OperativeId, PossessionId } from "../../core/ids.js";
import type { GameState } from "../../core/state.js";
import type { ModifierProvider, RuleContext } from "../contracts.js";
import { findPossessionDef, requireBoard } from "../effects/helpers.js";
import { isOperableOwnedPossession } from "../queries/possessions.js";

function extractDeclaredIds(params: Readonly<Record<string, unknown>>): readonly PossessionId[] {
  const raw = params["declaredItemIds"];
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is PossessionId => typeof v === "string");
}

function getOwnedDeclaredIds(
  state: GameState,
  declaredIds: readonly PossessionId[],
  eligibleOwnerIds?: ReadonlySet<string>,
): PossessionId[] {
  const board = requireBoard(state);
  const isProvince = board.province !== undefined;
  const valid: PossessionId[] = [];
  const seen = new Set<PossessionId>();
  for (const id of declaredIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const pos = board.possessions[id];
    if (pos === undefined || pos.ownerOperativeId === null) continue;
    if (isProvince ? !isOperableOwnedPossession(pos) : pos.zone !== "owned") continue;
    if (eligibleOwnerIds !== undefined && !eligibleOwnerIds.has(pos.ownerOperativeId)) continue;
    // Undeclared passive items have ZERO mechanical effect until explicitly declared
    valid.push(id);
  }
  return valid;
}

/**
 * Pure ModifierProvider hooks registered by WS-3B into the composition root.
 * Zero hardcoded entity IDs: inspects declarative Appendix A effects on declared possessions.
 */
export const detectionPossessionModifier: ModifierProvider = {
  id: "ws3b_possession_detection",
  hook: "detection",
  priority: 10,
  evaluate(state: GameState, params: Readonly<Record<string, unknown>>, context: RuleContext) {
    const declaredIds = getOwnedDeclaredIds(state, extractDeclaredIds(params));
    let effectivePdbDelta = 0;
    let ignorePilotNavCap = false;

    for (const id of declaredIds) {
      const def = findPossessionDef(context.campaign, id);
      if (def === undefined) continue;
      for (const mode of def.modes) {
        if (mode.trigger !== "on_detection_check" && mode.trigger !== "passive") continue;
        for (const eff of mode.effects) {
          if (eff.kind === "modify_pdb_level" && eff.effectiveOnly === true) {
            effectivePdbDelta += eff.delta;
          } else if (eff.kind === "override_rule_flag" && eff.flag === "ignore_pilot_nav_maneuver_cap") {
            ignorePilotNavCap = true;
          }
        }
      }
    }

    return {
      effectivePdbDelta,
      ignorePilotNavCap,
    };
  },
};

export const searchPossessionModifier: ModifierProvider = {
  id: "ws3b_possession_search",
  hook: "search",
  priority: 10,
  evaluate(state: GameState, params: Readonly<Record<string, unknown>>, context: RuleContext) {
    const searcherKind = params["searcherKind"] as "military" | "operative" | undefined;
    const declaredIds = getOwnedDeclaredIds(state, extractDeclaredIds(params));
    const board = requireBoard(state);
    let hidingDelta = 0;
    let intelligenceDelta = 0;
    let forceIntelligenceDelta = 0;
    const intelligenceDeltaByOwner: Record<OperativeId, number> = {};

    for (const id of declaredIds) {
      const def = findPossessionDef(context.campaign, id);
      const pos = board.possessions[id];
      const ownerId = pos?.ownerOperativeId ?? null;
      if (def === undefined) continue;
      for (const mode of def.modes) {
        if (mode.trigger !== "on_search_attempt" && mode.trigger !== "passive") continue;
        for (const eff of mode.effects) {
          if (eff.kind !== "modify_stat") continue;
          if (
            eff.searcherKinds !== undefined &&
            searcherKind !== undefined &&
            !eff.searcherKinds.includes(searcherKind)
          ) {
            continue;
          }
          if (eff.stat === "hiding") {
            hidingDelta += eff.delta;
          } else if (eff.stat === "intelligence") {
            intelligenceDelta += eff.delta;
            if (eff.appliesTo === "owner_force" || ownerId === null) {
              forceIntelligenceDelta += eff.delta;
            } else {
              intelligenceDeltaByOwner[ownerId] = (intelligenceDeltaByOwner[ownerId] ?? 0) + eff.delta;
            }
          }
        }
      }
    }

    return {
      hidingDelta,
      intelligenceDelta,
      forceIntelligenceDelta,
      intelligenceDeltaByOwner,
    };
  },
};

export const operativeCombatPossessionModifier: ModifierProvider = {
  id: "ws3b_possession_operative_combat",
  hook: "operative_combat",
  priority: 10,
  evaluate(state: GameState, params: Readonly<Record<string, unknown>>, context: RuleContext) {
    const combatSide = params["combatSide"] as "attacker" | "defender" | undefined;
    const combatMode = params["combatMode"] as CombatMode | undefined;
    const declaredIds = getOwnedDeclaredIds(state, extractDeclaredIds(params));

    const board = requireBoard(state);
    const items = declaredIds.flatMap(id => {
      const def = findPossessionDef(context.campaign, id);
      if (!def) return [];
      const ownerId = board.possessions[id]?.ownerOperativeId;
      const owner = ownerId ? board.operatives[ownerId] : undefined;
      return [{ def, combatAlreadyApplied: owner?.activeModifiers.some(m => m.sourceId === id && m.stat === "combat") ?? false }];
    });
    return combatItemModifiers(items, combatSide, combatMode);
  },
};

export const missionBonusPossessionModifier: ModifierProvider = {
  id: "ws3b_possession_mission_bonus",
  hook: "mission_bonus",
  priority: 10,
  evaluate(state: GameState, params: Readonly<Record<string, unknown>>, context: RuleContext) {
    const missionCode = params["missionCode"] as MissionCode | undefined;
    const declaredIds = getOwnedDeclaredIds(state, extractDeclaredIds(params));
    const board = requireBoard(state);
    let bonusDrawsDelta = 0;
    const statBonuses: Record<string, number> = {};
    const forceStatBonuses: Record<string, number> = {};
    const statBonusesByOwner: Record<OperativeId, Record<string, number>> = {};

    for (const id of declaredIds) {
      const def = findPossessionDef(context.campaign, id);
      const pos = board.possessions[id];
      const ownerId = pos?.ownerOperativeId ?? null;
      if (def === undefined) continue;
      for (const mode of def.modes) {
        if (mode.trigger !== "on_declare_mission" && mode.trigger !== "passive") continue;
        for (const eff of mode.effects) {
          if (eff.kind === "modify_bonus_draws") {
            bonusDrawsDelta += eff.delta;
          } else if (eff.kind === "modify_stat") {
            if (
              eff.missionCodeFilter !== undefined &&
              missionCode !== undefined &&
              !eff.missionCodeFilter.includes(missionCode)
            ) {
              continue;
            }
            if (eff.stat === "mission_bonus_draws") {
              bonusDrawsDelta += eff.delta;
            } else if (eff.stat !== "owner_choice") {
              statBonuses[eff.stat] = (statBonuses[eff.stat] ?? 0) + eff.delta;
              if (eff.appliesTo === "owner_force" || ownerId === null) {
                forceStatBonuses[eff.stat] = (forceStatBonuses[eff.stat] ?? 0) + eff.delta;
              } else {
                const ownerMap = (statBonusesByOwner[ownerId] ??= {});
                ownerMap[eff.stat] = (ownerMap[eff.stat] ?? 0) + eff.delta;
              }
            }
          }
        }
      }
    }

    return {
      bonusDrawsDelta,
      statBonuses,
      forceStatBonuses,
      statBonusesByOwner,
    };
  },
};

export const POSSESSION_MODIFIER_PROVIDERS: readonly ModifierProvider[] = Object.freeze([
  detectionPossessionModifier,
  searchPossessionModifier,
  operativeCombatPossessionModifier,
  missionBonusPossessionModifier,
]);
