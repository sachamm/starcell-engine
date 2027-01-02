import { resolveCharacterDefById } from "../../core/character-resolve.js";
import type { EnvironId, OperativeId, PlanetId, Role } from "../../core/ids.js";
import type { GameState } from "../../core/state.js";
import { effectiveUnitEnvironAffinity, resolveEffectiveUnitTemplate } from "../../core/unit-resolve.js";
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
import { computeHomeworldRoyaltyBonus } from "../province/sovereigns-and-repair.js";
import { provinceLossMultiplier } from "../queries/province-queries.js";
import {
  buildMilitaryCombatProfile,
  lookupMilitaryCrtCell,
} from "../tables/military-crt.js";

function computeProfileGroundLeadershipBigInt(
  state: GameState,
  campaign: Parameters<typeof findCharacterDef>[0],
  leaderId: OperativeId | null,
  planetId: PlanetId | undefined,
  combatSide: "attacker" | "defender",
  isProvince: boolean,
): bigint {
  if (leaderId === null) return 0n;
  if (!isProvince) {
    return BigInt(findCharacterDef(campaign, leaderId)?.leadership ?? 0);
  }
  const board = requireBoard(state);
  const provSovs = board.province?.sovereigns as
    | Readonly<Record<string, { readonly status?: string; readonly controller?: Role | null }>>
    | undefined;
  if (provSovs !== undefined && Object.hasOwn(provSovs, leaderId) && board.operatives[leaderId] === undefined) {
    const sovDef = campaign.sovereigns?.find((s) => s.id === leaderId);
    return BigInt(Math.max(0, sovDef?.groundLeadership ?? 0));
  }
  const charDef = resolveCharacterDefById(campaign, leaderId);
  if (charDef === undefined) return 0n;
  const base = charDef.groundLeadership ?? charDef.leadership;
  const royaltyBonus =
    planetId !== undefined
      ? computeHomeworldRoyaltyBonus({
          planetId,
          homePlanetIds: charDef.homePlanetIds ?? [],
          ...(charDef.royalHomePlanetIds !== undefined ? { royalHomePlanetIds: charDef.royalHomePlanetIds } : {}),
          ...(charDef.royalAffiliationIds !== undefined ? { royalAffiliationIds: charDef.royalAffiliationIds } : {}),
          baseLeadership: base,
        }).leadershipBonus
      : 0;
  const op = board.operatives[leaderId];
  let modDeltaBig = 0n;
  if (op !== undefined) {
    for (const mod of op.activeModifiers) {
      if (mod.stat !== "leadership") continue;
      if (mod.combatSide !== undefined && mod.combatSide !== "any" && mod.combatSide !== combatSide) {
        continue;
      }
      modDeltaBig += BigInt(mod.delta);
    }
  }
  const total = BigInt(base) + BigInt(royaltyBonus) + modDeltaBig;
  return total > 0n ? total : 0n;
}

/**
 * Pure military combat profile provider injected into WS-3B queries & legal builders.
 */
export const militaryProfileProvider: ProfileProviderFn = (state, params, context) => {
  const board = requireBoard(state);
  const isProvince = board.province !== undefined;
  const environId = params["environId"] as EnvironId | undefined;
  const attackerRole = (params["attackerRole"] as Role | undefined) ?? state.activeTurnRole ?? "insurgent";
  const attackerLeaderId = (params["attackerLeaderId"] as OperativeId | null | undefined) ?? null;
  const defenderLeaderId = (params["defenderLeaderId"] as OperativeId | null | undefined) ?? null;
  const isRebellionCombat = params["isRebellionCombat"] === true;
  const determinedAssault = isProvince && params["determinedAssault"] === true;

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

  let attStrengthBig: bigint;
  let defStrengthBig: bigint;
  let hegemonyHasElite = false;

  if (isProvince) {
    const attOrdinary = attUnits.filter((u) => {
      const tpl = findUnitTemplate(context.campaign, u.templateId);
      if (tpl === undefined) return false;
      const eff = resolveEffectiveUnitTemplate(tpl, "province");
      return eff.unitClass !== "specialist_ambush" && eff.environCombat > 0;
    });
    const defOrdinary = defUnits.filter((u) => {
      const tpl = findUnitTemplate(context.campaign, u.templateId);
      if (tpl === undefined) return false;
      const eff = resolveEffectiveUnitTemplate(tpl, "province");
      return eff.unitClass !== "specialist_ambush" && eff.environCombat > 0;
    });
    const defSpecialists = defUnits.filter((u) => {
      const tpl = findUnitTemplate(context.campaign, u.templateId);
      return tpl !== undefined && resolveEffectiveUnitTemplate(tpl, "province").unitClass === "specialist_ambush";
    });
    if (attOrdinary.length === 0) {
      return Object.freeze({ valid: false, attStrength: 0, defStrength: 0 });
    }
    attStrengthBig = attOrdinary.reduce((sum, u) => {
      const tpl = findUnitTemplate(context.campaign, u.templateId);
      return sum + BigInt(tpl !== undefined ? resolveEffectiveUnitTemplate(tpl, "province").environCombat : 0);
    }, 0n);
    const defActive = defOrdinary.length > 0 ? defOrdinary : defSpecialists;
    defStrengthBig = defActive.reduce((sum, u) => {
      const tpl = findUnitTemplate(context.campaign, u.templateId);
      return sum + BigInt(tpl !== undefined ? resolveEffectiveUnitTemplate(tpl, "province").environCombat : 0);
    }, 0n);
    const hegemonyUnits = attackerRole === "hegemony" ? attOrdinary : defOrdinary;
    hegemonyHasElite = hegemonyUnits.some((u) => {
      const tpl = findUnitTemplate(context.campaign, u.templateId);
      return tpl !== undefined && resolveEffectiveUnitTemplate(tpl, "province").unitClass === "elite";
    });
  } else {
    attStrengthBig = BigInt(sumUnitsStrength(attUnits, context.campaign));
    defStrengthBig = BigInt(sumUnitsStrength(defUnits, context.campaign));
  }

  const attStrength = Number(attStrengthBig);
  const defStrength = Number(defStrengthBig);

  if (attStrengthBig <= 0n || defStrengthBig <= 0n) {
    return Object.freeze({ valid: false, attStrength, defStrength });
  }

  const planetId = board.environs[environId]?.planetId;
  const attLeaderBig = computeProfileGroundLeadershipBigInt(
    state,
    context.campaign,
    attackerLeaderId,
    planetId,
    "attacker",
    isProvince,
  );
  const defLeaderBig = computeProfileGroundLeadershipBigInt(
    state,
    context.campaign,
    defenderLeaderId,
    planetId,
    "defender",
    isProvince,
  );

  const insurgentUnits = attackerRole === "insurgent" ? attUnits : defUnits;
  const insurgentMatchesEnvironType = insurgentUnits.some((u) => {
    const tpl = findUnitTemplate(context.campaign, u.templateId);
    if (tpl === undefined) return false;
    if (isProvince) {
      const eff = resolveEffectiveUnitTemplate(tpl, "province");
      return effectiveUnitEnvironAffinity(u, eff) === envDef.environType;
    }
    return tpl.environAffinity === envDef.environType;
  });

  const profile = buildMilitaryCombatProfile({
    attackerRole,
    attackerStrength: attStrengthBig,
    defenderStrength: defStrengthBig,
    attackerLeaderRating: attLeaderBig,
    defenderLeaderRating: defLeaderBig,
    insurgentMatchesEnvironType,
    environActionSection: envDef.actionSection,
    hegemonyHasElite,
    hegemonyHasLeader:
      attackerRole === "hegemony" ? attackerLeaderId !== null : defenderLeaderId !== null,
    isRebellionCombat,
    insurgentHasLeader:
      attackerRole === "insurgent" ? attackerLeaderId !== null : defenderLeaderId !== null,
    ...(determinedAssault ? { extraShift: -2 } : {}),
  });

  const lossMultiplier = isProvince
    ? provinceLossMultiplier(
        attStrengthBig + defStrengthBig,
        context.ruleset.config.variantFlags.largeBattleCasualtyScaling === true,
        determinedAssault,
      )
    : 1;
  const crtProfile = isProvince ? "province_strict" : "legacy";

  let minAttLoss = Number.POSITIVE_INFINITY;
  let maxAttLoss = 0;
  let minDefLoss = Number.POSITIVE_INFINITY;
  let maxDefLoss = 0;

  for (let die = 1; die <= 6; die += 1) {
    const cell = lookupMilitaryCrtCell(
      profile.finalColumnIndex,
      die,
      context.ruleset.config.tableOverrides,
      crtProfile,
    );
    const al = cell.attackerLoss * lossMultiplier;
    const dl = cell.defenderLoss * lossMultiplier;
    minAttLoss = Math.min(minAttLoss, al);
    maxAttLoss = Math.max(maxAttLoss, al);
    minDefLoss = Math.min(minDefLoss, dl);
    maxDefLoss = Math.max(maxDefLoss, dl);
  }

  const attOps = getOperativesInEnviron(board, environId, attackerRole, "military_stack");
  const defOps = getOperativesInEnviron(board, environId, defenderRole, "military_stack");
  const hasAttachedSovereign = (role: Role): boolean => {
    if (!isProvince || board.province?.sovereigns === undefined) return false;
    const sovs = board.province.sovereigns as Readonly<
      Record<
        string,
        {
          readonly status?: string;
          readonly controller?: Role | null;
          readonly location?: { readonly kind: "environ"; readonly environId: EnvironId } | { readonly kind: "orbit"; readonly planetId: PlanetId };
          readonly currentMilitaryUnitId?: string | null;
        }
      >
    >;
    return Object.values(sovs).some(
      (s) =>
        s.status === "summoned" &&
        s.controller === role &&
        s.location?.kind === "environ" &&
        s.location.environId === environId &&
        s.currentMilitaryUnitId !== undefined &&
        s.currentMilitaryUnitId !== null,
    );
  };
  const postEliminationSquadRisk =
    (maxAttLoss >= attStrength && (attOps.length > 0 || hasAttachedSovereign(attackerRole))) ||
    (maxDefLoss >= defStrength && (defOps.length > 0 || hasAttachedSovereign(defenderRole)));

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
