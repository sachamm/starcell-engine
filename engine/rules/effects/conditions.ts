import type { ProvinceBoard } from "../province/types.js";
import { resolveVariants } from "../variants/resolver.js";
import { eligibleSubstitutes, findPlanetDef } from "./helpers.js";
import type { Condition } from "../../core/campaign.js";
import type { PlanetId } from "../../core/ids.js";
import type { GameState } from "../../core/state.js";
import { isLoyaltyLocked, oppositeRole, shiftLoyaltyValue } from "../queries/tables.js";
import {
  findCharacterDef,
  findEnvironDef,
  findMissionDef,
  findPlanetIdForEnviron,
  getActualController,
  getBaseStat,
  getEffectiveOperativeStat,
  getOperativesInEnviron,
  getUnitsInEnviron,
  isOperativeDetectedForTargeting,
  requireBoard,
} from "./helpers.js";
import type { EffectEvalContext } from "./types.js";

function resolvePlanetId(state: GameState, ctx: EffectEvalContext): PlanetId | undefined {
  if (ctx.planetId !== undefined) return ctx.planetId;
  if (ctx.environId !== undefined && state.board !== undefined) {
    return findPlanetIdForEnviron(state.board, ctx.environId);
  }
  return undefined;
}

/**
 * Exhaustive evaluator for all 27 Appendix A Condition variants.
 */
export function evaluateCondition(
  condition: Condition,
  state: GameState,
  ctx: EffectEvalContext & { readonly sovereignEligible?: boolean; readonly friendlyPrisonerInOrbit?: boolean },
): boolean {
  const board = requireBoard(state);
  const { campaign } = ctx.ruleContext;
  const enemyRole = oppositeRole(ctx.actorRole);
  const planetId = resolvePlanetId(state, ctx);
  const planet = planetId !== undefined ? board.planets[planetId] : undefined;
  const environ = ctx.environId !== undefined ? board.environs[ctx.environId] : undefined;
  const environDef = ctx.environId !== undefined ? findEnvironDef(campaign, ctx.environId) : undefined;

  switch (condition.kind) {
    case "actor_role":
      return ctx.actorRole === condition.role;

    case "actor_kind": {
      const kind =
        ctx.actorKind ??
        (ctx.groupId !== undefined && board.missionGroups[ctx.groupId]?.isCamp
          ? "camp"
          : "operative_group");
      return kind === condition.is;
    }

    case "planet_control_state":
      return planet !== undefined && condition.states.includes(planet.controlState);

    case "planet_controlled_by": {
      if (planetId === undefined) return false;
      const actual = getActualController(board, planetId);
      if (condition.controller === "none") return actual === "neither";
      if (condition.controller === "actor") return actual === ctx.actorRole;
      if (condition.controller === "opponent") return actual === enemyRole;
      return actual === condition.controller;
    }

    case "planet_loyalty_in":
      return planet !== undefined && condition.levels.includes(planet.loyalty);

    case "loyalty_favors": {
      if (planet === undefined || isLoyaltyLocked(planet.controlState)) {
        return false;
      }
      if (planet.loyalty === 0) {
        return false;
      }
      const favoredRole = planet.loyalty > 0 ? "hegemony" : "insurgent";
      if (condition.side === "phasing") return favoredRole === ctx.actorRole;
      if (condition.side === "non_phasing") return favoredRole === enemyRole;
      return favoredRole === condition.side;
    }

    case "environ_type_in":
      return environDef !== undefined && condition.types.includes(environDef.environType);

    case "has_coup_rating":
      return environDef !== undefined && (environDef.coupRating !== null) === condition.expected;

    case "has_coup_marker":
      return planet !== undefined && planet.coupMarker === condition.expected;

    case "friendly_camp_in_environ":
      return environ !== undefined && environ.hasInsurgentCamp === condition.expected;

    case "enemy_present_in_environ": {
      if (ctx.environId === undefined) return false;
      const hasMil = getUnitsInEnviron(board, ctx.environId, enemyRole).length > 0;
      const hasOps = getOperativesInEnviron(board, ctx.environId, enemyRole).some(
        (o) => o.lane === "military_stack" || o.lane === "mission_stack",
      );
      if (condition.unitKind === "military") return hasMil;
      if (condition.unitKind === "operative") return hasOps;
      return hasMil || hasOps;
    }

    case "detected_enemy_operative_present": {
      if (condition.scope === "environ") {
        if (ctx.environId === undefined) return false;
        return getOperativesInEnviron(board, ctx.environId, enemyRole).some(
          isOperativeDetectedForTargeting,
        );
      }
      if (planet === undefined) return false;
      for (const envId of planet.environIds) {
        if (
          getOperativesInEnviron(board, envId, enemyRole).some(isOperativeDetectedForTargeting)
        ) {
          return true;
        }
      }
      return false;
    }

    case "enemy_leader_with_military": {
      if (ctx.environId === undefined) return false;
      const hasEnemyMil = getUnitsInEnviron(board, ctx.environId, enemyRole).length > 0;
      if (!hasEnemyMil) return false;
      const milOps = getOperativesInEnviron(board, ctx.environId, enemyRole, "military_stack");
      return milOps.some((op) => {
        const charDef = findCharacterDef(campaign, op.id);
        return charDef !== undefined && getEffectiveOperativeStat(op, charDef, "leadership") >= 1;
      });
    }

    case "base_state": {
      if (planet === undefined || planetId === undefined) return false;
      const controller = ctx.boundBaseController ?? getActualController(board, planetId);
      const expectedRole = condition.owner === "actor" ? ctx.actorRole : enemyRole;
      if (controller !== expectedRole) return false;
      if (planet.pdbStatus !== condition.status) return false;
      if (condition.minLevel !== undefined && planet.pdbLevel < condition.minLevel) {
        return false;
      }
      return true;
    }

    case "sovereign_eligible":
      if (!board.province) return ctx.sovereignEligible === true;
      if (!planetId || !planet || !ctx.environId || ctx.ruleContext.ruleset.config.tier !== "province") return false;
      if (planet.controlState === "rebellion" && !resolveVariants(ctx.ruleContext.ruleset.config).active["VAR-EO-10"]) return false;
      return (campaign.sovereigns ?? []).some(s => {
        const runtime = (board as ProvinceBoard).province.sovereigns?.[s.id];
        if (!runtime || (runtime.status !== undefined && runtime.status !== "unsummoned") ||
            s.homeEnvironId !== ctx.environId || s.homePlanetId !== planetId ||
            runtime?.activated || runtime?.assassinated || runtime?.capturedOrRemoved ||
            board.activatedSovereignIds?.includes(s.id) || !s.sovereignConfig.alignmentEligibility.includes(ctx.actorRole)) return false;
        const populations = findPlanetDef(campaign, planetId)?.starFaringPopulations ?? [];
        const home = s.homePopulationId ?? populations[0];
        if (populations.length > 1 && !s.homePopulationId) return false;
        let regional = 0, matching = 0;
        for (const sys of campaign.galaxy.systems) for (const p of sys.planets) {
          const control = board.planets[p.id]?.controlState;
          if (control !== "rebellion" && control !== "insurgent_controlled") continue;
          if (sys.provinceId === s.provinceId) regional++;
          if (home && p.starFaringPopulations?.includes(home)) matching++;
        }
        return Math.max(regional, matching) >= s.sovereignConfig.activationThreshold;
      });
    case "friendly_prisoner_in_orbit":
      return board.province ? !!planetId && Object.values(board.operatives).some(o => o.lane === "prisoner" &&
        o.role === ctx.actorRole && o.planetId === planetId && o.environId === null) : ctx.friendlyPrisonerInOrbit === true;
    case "friendly_prisoner_present": {
      if (condition.scope === "environ") {
        if (ctx.environId === undefined) return false;
        return getOperativesInEnviron(board, ctx.environId, ctx.actorRole, "prisoner").length > 0;
      }
      if (planet === undefined) return false;
      return planet.environIds.some(
        (envId) => getOperativesInEnviron(board, envId, ctx.actorRole, "prisoner").length > 0,
      );
    }

    case "enemy_prisoner_present": {
      if (condition.scope === "environ") {
        if (ctx.environId === undefined) return false;
        return getOperativesInEnviron(board, ctx.environId, enemyRole, "prisoner").length > 0;
      }
      if (planet === undefined) return false;
      return planet.environIds.some(
        (envId) => getOperativesInEnviron(board, envId, enemyRole, "prisoner").length > 0,
      );
    }

    case "pool_nonempty": {
      const targetRole = condition.role === "actor" ? ctx.actorRole : condition.role;
      return (targetRole === ctx.actorRole && eligibleSubstitutes(state, ctx).length > 0) || Object.values(board.operatives).some(
        (op) => op.role === targetRole && op.lane === "reserve",
      );
    }

    case "active_operatives_lte_starting_count": {
      const startingCount = board.startingOperativeCountByRole[ctx.actorRole];
      let activeCount = 0;
      for (const op of Object.values(board.operatives)) {
        if (op.role === ctx.actorRole && op.lane !== "eliminated" && op.lane !== "reserve") {
          activeCount += 1;
        }
      }
      return activeCount <= startingCount;
    }

    case "possession_deck_nonempty":
      return Object.values(board.possessions).some((p) => p.zone === "deck" && (!board.province ||
        campaign.possessions.possessions.some(d => d.id === p.id)));

    case "co_assigned_mission_can_reach_loyalty": {
      if (planet === undefined || ctx.environId === undefined || isLoyaltyLocked(planet.controlState)) {
        return false;
      }
      // Deduplicate and combine maximum shifts across existing and co-assigned non-aborted missions
      // matching condition.codes so submission order ([R, D] vs [D, R]) never changes eligibility.
      const combinedCodes = new Set<string>();
      for (const group of Object.values(board.missionGroups)) {
        if (
          group.environId === ctx.environId &&
          group.role === ctx.actorRole &&
          !group.aborted &&
          !group.completed &&
          condition.codes.includes(group.missionCode)
        ) {
          combinedCodes.add(group.missionCode);
        }
      }
      for (const code of ctx.coAssignedCodesInEnviron ?? []) {
        if (condition.codes.includes(code)) {
          combinedCodes.add(code);
        }
      }
      let maxCombinedShift = 0;
      for (const code of combinedCodes) {
        const def = findMissionDef(campaign, code as typeof condition.codes[number], ctx.actorRole, ctx.ruleContext.ruleset.config.tier);
        const maxShift = def !== undefined ? def.maxLetters : 2;
        maxCombinedShift += maxShift;
      }
      if (maxCombinedShift <= 0) {
        return false;
      }
      const shifted = shiftLoyaltyValue(planet.loyalty, maxCombinedShift, "toward_actor", ctx.actorRole);
      // Check if shifted reaches or passes condition.level in actor's direction
      if (ctx.actorRole === "insurgent") {
        return shifted <= condition.level;
      }
      return shifted >= condition.level;
    }

    case "actor_min_stat": {
      if (ctx.actorOperativeId === undefined) return false;
      const op = board.operatives[ctx.actorOperativeId];
      const charDef = findCharacterDef(campaign, ctx.actorOperativeId);
      if (op === undefined || charDef === undefined) return false;
      return getEffectiveOperativeStat(op, charDef, condition.stat) >= condition.min;
    }

    case "group_any_min_stat": {
      const memberIds: readonly string[] =
        ctx.groupId !== undefined && board.missionGroups[ctx.groupId] !== undefined
          ? board.missionGroups[ctx.groupId]!.memberIds
          : ctx.memberIds !== undefined
            ? ctx.memberIds
            : ctx.actorOperativeId !== undefined
              ? [ctx.actorOperativeId]
              : [];
      for (const id of memberIds) {
        const op = board.operatives[id];
        const charDef = findCharacterDef(campaign, id);
        if (op === undefined || charDef === undefined) continue;
        const val = condition.useEffective
          ? getEffectiveOperativeStat(op, charDef, condition.stat)
          : getBaseStat(charDef, condition.stat);
        if (val >= condition.min) return true;
      }
      return false;
    }

    case "actor_has_tag": {
      if (ctx.actorOperativeId === undefined) return false;
      const charDef = findCharacterDef(campaign, ctx.actorOperativeId);
      return charDef?.tags?.includes(condition.tag) ?? false;
    }

    case "co_located_with": {
      if (ctx.environId === undefined) return false;
      const target = board.operatives[condition.operativeId];
      return (
        target !== undefined &&
        target.environId === ctx.environId &&
        (target.lane === "military_stack" || target.lane === "mission_stack")
      );
    }

    case "mission_code_in": {
      const code =
        ctx.missionCode ??
        (ctx.groupId !== undefined ? board.missionGroups[ctx.groupId]?.missionCode : undefined);
      return code !== undefined && condition.codes.includes(code);
    }

    case "all_of":
      return condition.conditions.every((c) => evaluateCondition(c, state, ctx));

    case "any_of":
      return condition.conditions.some((c) => evaluateCondition(c, state, ctx));

    case "not":
      return !evaluateCondition(condition.condition, state, ctx);
  }
}
