import type { StatKey } from "../../core/campaign.js";
import type { EnvironId, MissionCode, OperativeId, PossessionId, Role } from "../../core/ids.js";
import type { GameState } from "../../core/state.js";
import type { ProfileProviderFn, RuleContext } from "../contracts.js";
import { evaluateCondition } from "../effects/conditions.js";
import {
  findCharacterDef,
  findEnvironDef,
  findMissionDef,
  getEffectiveOperativeStat,
  requireBoard,
} from "../effects/helpers.js";
import { missionBonusPossessionModifier } from "../possessions/modifiers.js";
import { evaluateBonusDrawFormula } from "../queries/tables.js";
import { CAMP_ALLOWED_MISSIONS, isInsurgentCampUsable } from "./camp-sweep.js";

export interface MissionProfileResult {
  readonly eligible: boolean;
  readonly reasons: readonly string[];
  readonly bonusDraws: number;
  readonly drawLimit: number;
  readonly minLetters: number;
  readonly maxLetters: number;
}

/**
 * Shared pure Mission eligibility and bonus-draw profile (v5 §2.5).
 */
export function buildMissionProfile(
  state: GameState,
  params: Readonly<Record<string, unknown>>,
  context: RuleContext,
): MissionProfileResult {
  const board = requireBoard(state);
  const environId = params["environId"] as EnvironId;
  const missionCode = params["missionCode"] as MissionCode;
  const role = (params["role"] as Role | undefined) ?? state.activeTurnRole ?? "insurgent";
  const memberIds = (params["memberIds"] as readonly OperativeId[] | undefined) ?? [];
  const isCamp = params["isCamp"] === true;
  const declaredItemIds = (params["declaredItemIds"] as readonly PossessionId[] | undefined) ?? [];
  const coAssignedCodesInEnviron =
    params["coAssignedCodesInEnviron"] as readonly MissionCode[] | undefined;

  const env = board.environs[environId];
  const envDef = findEnvironDef(context.campaign, environId);
  const missionDef = findMissionDef(context.campaign, missionCode, role);
  const reasons: string[] = [];

  if (env === undefined || envDef === undefined) {
    return { eligible: false, reasons: ["Environ not found."], bonusDraws: 0, drawLimit: 0, minLetters: 1, maxLetters: 1 };
  }
  if (missionDef === undefined) {
    return {
      eligible: false,
      reasons: [`Mission "${missionCode}" is not available for ${role}.`],
      bonusDraws: 0,
      drawLimit: envDef.size,
      minLetters: 1,
      maxLetters: 1,
    };
  }
  if (!missionDef.availableTiers.includes(context.ruleset.config.tier)) {
    reasons.push(`Mission "${missionCode}" is out of tier.`);
  }

  // Duplicate mission code in same Environ check
  const duplicate = Object.values(board.missionGroups).some(
    (g) => g.environId === environId && g.role === role && g.missionCode === missionCode && !g.aborted,
  );
  if (duplicate) {
    reasons.push(`Mission "${missionCode}" is already assigned in this Environ.`);
  }

  if (isCamp) {
    if (!isInsurgentCampUsable(state, environId)) {
      reasons.push("Insurgent camp is not usable this turn.");
    }
    if (!missionDef.allowedForCamp || !CAMP_ALLOWED_MISSIONS.includes(missionCode)) {
      reasons.push(`Insurgent camp cannot perform mission "${missionCode}".`);
    }
  } else {
    if (memberIds.length === 0) {
      reasons.push("At least one eligible operative is required.");
    }
    for (const id of memberIds) {
      const op = board.operatives[id];
      if (op === undefined || op.role !== role || op.environId !== environId || op.lane !== "mission_stack") {
        reasons.push(`Operative "${id}" is not in the Environ's mission stack.`);
      } else if (op.disabledThisPhase) {
        reasons.push(`Operative "${id}" is disabled this phase.`);
      }
    }
  }

  const survivingMemberIds = memberIds.filter((id) => {
    const op = board.operatives[id];
    return (
      op !== undefined &&
      op.role === role &&
      op.environId === environId &&
      op.lane === "mission_stack"
    );
  });

  const evalCtx = {
    ruleContext: context,
    actorRole: role,
    actorKind: isCamp ? ("camp" as const) : ("operative_group" as const),
    environId,
    planetId: env.planetId,
    missionCode,
    memberIds: survivingMemberIds,
    ...(coAssignedCodesInEnviron !== undefined ? { coAssignedCodesInEnviron } : {}),
    ...(survivingMemberIds[0] !== undefined ? { actorOperativeId: survivingMemberIds[0] } : {}),
  };

  for (const cond of missionDef.assignPrerequisites) {
    if (!evaluateCondition(cond, state, evalCtx)) {
      reasons.push(`Prerequisite "${cond.kind}" is not met.`);
    }
  }

  const planet = board.planets[env.planetId];
  const modEval = missionBonusPossessionModifier.evaluate(
    state,
    { missionCode, declaredItemIds },
    context,
  );
  const itemBonusDelta = Number(modEval["bonusDrawsDelta"] ?? 0);
  const itemStatBonusesByOwner =
    (modEval["statBonusesByOwner"] as Readonly<Record<OperativeId, Readonly<Record<string, number>>>> | undefined) ??
    {};
  const itemForceStatBonuses =
    (modEval["forceStatBonuses"] as Readonly<Record<string, number>> | undefined) ?? {};

  // R-P2-8: Add owner-keyed item stat bonuses to the owner's stat BEFORE taking max() across the group
  const maxGroupStat = (stat: StatKey): number => {
    let max = 0;
    for (const id of survivingMemberIds) {
      const op = board.operatives[id];
      const charDef = findCharacterDef(context.campaign, id);
      if (op === undefined || charDef === undefined) continue;
      const val =
        getEffectiveOperativeStat(op, charDef, stat, { missionCode }) +
        (itemStatBonusesByOwner[id]?.[stat] ?? 0) +
        (itemForceStatBonuses[stat] ?? 0);
      if (val > max) max = val;
    }
    return max;
  };

  const bonusDraws = isCamp
    ? 0 // Camps ALWAYS have 0 bonus draws (even with extra_bonus_draw event)
    : env.missionPhaseFlags.blockBonusDraws
      ? 0
      : evaluateBonusDrawFormula(missionDef.bonusDrawFormula, {
          role,
          isCamp,
          groupSize: survivingMemberIds.length,
          loyalty: planet?.loyalty ?? 0,
          coupRating: envDef.coupRating,
          maxGroupStat,
          extraBonusDraws: itemBonusDelta + env.missionPhaseFlags.extraBonusDraws,
        });

  return {
    eligible: reasons.length === 0,
    reasons,
    bonusDraws,
    drawLimit: envDef.size,
    minLetters: missionDef.minLetters,
    maxLetters: missionDef.maxLetters,
  };
}

export const missionsProfileProvider: ProfileProviderFn = (state, params, context) => {
  return buildMissionProfile(state, params, context) as unknown as Readonly<Record<string, unknown>>;
};
