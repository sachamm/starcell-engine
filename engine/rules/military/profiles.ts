import type { EnvironId, OperativeId, Role } from "../../core/ids.js";
import type { ProfileProviderFn } from "../contracts.js";
import {
  findCharacterDef,
  findEnvironDef,
  findUnitTemplate,
  getOnMapUnitsInEnviron,
  getOperativesInEnviron,
  opponentOf,
  requireBoard,
  sumUnitsStrength,
} from "../politics/state-helpers.js";
import {
  buildMilitaryCombatProfile,
  lookupMilitaryCrtCell,
} from "../tables/military-crt.js";

/**
 * Pure military combat profile provider injected into WS-3B queries & legal builders.
 */
export const militaryProfileProvider: ProfileProviderFn = (state, params, context) => {
  const board = requireBoard(state);
  const environId = params["environId"] as EnvironId | undefined;
  const attackerRole = (params["attackerRole"] as Role | undefined) ?? state.activeTurnRole ?? "insurgent";
  const attackerLeaderId = (params["attackerLeaderId"] as OperativeId | null | undefined) ?? null;
  const defenderLeaderId = (params["defenderLeaderId"] as OperativeId | null | undefined) ?? null;
  const isRebellionCombat = params["isRebellionCombat"] === true;

  if (environId === undefined) {
    return Object.freeze({ valid: false });
  }
  const envDef = findEnvironDef(context.campaign, environId);
  if (envDef === undefined) {
    return Object.freeze({ valid: false });
  }

  const defenderRole = opponentOf(attackerRole);
  const attUnits = getOnMapUnitsInEnviron(board, environId, attackerRole);
  const defUnits = getOnMapUnitsInEnviron(board, environId, defenderRole);
  const attStrength = sumUnitsStrength(attUnits, context.campaign);
  const defStrength = sumUnitsStrength(defUnits, context.campaign);

  if (attStrength <= 0 || defStrength <= 0) {
    return Object.freeze({ valid: false, attStrength, defStrength });
  }

  const attLeaderDef =
    attackerLeaderId !== null ? findCharacterDef(context.campaign, attackerLeaderId) : undefined;
  const defLeaderDef =
    defenderLeaderId !== null ? findCharacterDef(context.campaign, defenderLeaderId) : undefined;

  const insurgentUnits = attackerRole === "insurgent" ? attUnits : defUnits;
  const insurgentMatchesEnvironType = insurgentUnits.some((u) => {
    const tpl = findUnitTemplate(context.campaign, u.templateId);
    return tpl?.environAffinity === envDef.environType;
  });

  const profile = buildMilitaryCombatProfile({
    attackerRole,
    attackerStrength: attStrength,
    defenderStrength: defStrength,
    attackerLeaderRating: attLeaderDef?.leadership ?? 0,
    defenderLeaderRating: defLeaderDef?.leadership ?? 0,
    insurgentMatchesEnvironType,
    environActionSection: envDef.actionSection,
    hegemonyHasLeader:
      attackerRole === "hegemony" ? attackerLeaderId !== null : defenderLeaderId !== null,
    isRebellionCombat,
    insurgentHasLeader:
      attackerRole === "insurgent" ? attackerLeaderId !== null : defenderLeaderId !== null,
  });

  let minAttLoss = Number.POSITIVE_INFINITY;
  let maxAttLoss = 0;
  let minDefLoss = Number.POSITIVE_INFINITY;
  let maxDefLoss = 0;

  for (let die = 1; die <= 6; die += 1) {
    const cell = lookupMilitaryCrtCell(
      profile.finalColumnIndex,
      die,
      context.ruleset.config.tableOverrides,
    );
    minAttLoss = Math.min(minAttLoss, cell.attackerLoss);
    maxAttLoss = Math.max(maxAttLoss, cell.attackerLoss);
    minDefLoss = Math.min(minDefLoss, cell.defenderLoss);
    maxDefLoss = Math.max(maxDefLoss, cell.defenderLoss);
  }

  const attOps = getOperativesInEnviron(board, environId, attackerRole, "military_stack");
  const defOps = getOperativesInEnviron(board, environId, defenderRole, "military_stack");
  const postEliminationSquadRisk =
    (maxAttLoss >= attStrength && attOps.length > 0) ||
    (maxDefLoss >= defStrength && defOps.length > 0);

  return Object.freeze({
    valid: true,
    profile,
    attackerStrength: attStrength,
    defenderStrength: defStrength,
    attackerLossRange: Object.freeze([minAttLoss, maxAttLoss]),
    defenderLossRange: Object.freeze([minDefLoss, maxDefLoss]),
    postEliminationSquadRisk,
  });
};
