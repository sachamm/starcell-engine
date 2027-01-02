import type { MissionDef } from "../../core/campaign.js";
import type { MissionLocation } from "../../core/frames.js";
import { evaluateOperativeTraits, type TraitParticipant } from "../../core/trait-resolve.js";
import { computeHomeworldRoyaltyBonus, sovereignDiplomacyDrawDelta } from "../province/sovereigns-and-repair.js";
import type { ProvinceBoard } from "../province/types.js";
import { computeTransportEvasion } from "../queries/tables/detection.js";
import { evaluateBonusDrawFormulaRaw, type BonusDrawEvalContext } from "../queries/tables.js";
import { resolveEligibleDeclaredMissionMode, resolveEffectiveMissionMinLetters, findTransportDef,
  accumulateGroupBonusDrawDelta } from "../effects/helpers.js";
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
  readonly rawBonusDraws?: number;
  readonly selectedModes?: readonly NonNullable<ReturnType<typeof resolveEligibleDeclaredMissionMode>>[];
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

  if (context.ruleset.config.tier === "province" && (missionCode === "H" || missionCode === "Q")) {
    return { eligible: false, reasons: ['Mission "' + missionCode + '" is out of tier.'],
      bonusDraws: 0, drawLimit: 0, minLetters: 1, maxLetters: 1 };
  }
  if (board.province) {
    return provinceProfile(state, params, context, missionCode, role, memberIds, declaredItemIds, isCamp);
  }
  const env = board.environs[environId];
  const envDef = findEnvironDef(context.campaign, environId);
  const missionDef = findMissionDef(context.campaign, missionCode, role, context.ruleset.config.tier);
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

export function resolveEffectiveMissionBonusDraws(def: MissionDef, formula: BonusDrawEvalContext,
  participants: readonly TraitParticipant[], homeworldRoyaltyDrawDelta: number, diplomacyDelta: number,
  itemBonusDelta: number, groupDelta: number) {
  if (formula.isCamp) return 0;
  const traits = evaluateOperativeTraits({ tier: "province", trigger: "on_declare_mission",
    stat: "mission_bonus_draws", role: formula.role, missionCode: def.code,
    locationScope: def.locationScope, participants, loyalty: formula.loyalty });
  return evaluateBonusDrawFormulaRaw(def.bonusDrawFormula, formula) + traits.delta +
    homeworldRoyaltyDrawDelta + diplomacyDelta + itemBonusDelta + groupDelta;
}

function provinceProfile(state: GameState, params: Readonly<Record<string, unknown>>, context: RuleContext,
  code: MissionCode, role: Role, ids: readonly OperativeId[], items: readonly PossessionId[], isCamp: boolean) {
  const board = requireBoard(state) as ProvinceBoard;
  const { campaign } = context;
  const location = params["location"] as MissionLocation | undefined ??
    { kind: "environ", environId: params["environId"] as EnvironId };
  const environId = location.kind === "environ" ? location.environId : undefined;
  const env = environId ? board.environs[environId] : undefined;
  const environ = environId ? findEnvironDef(campaign, environId) : undefined;
  const planetId = location.kind === "orbit" ? location.planetId : env?.planetId;
  const def = campaign.missions.find(m => m.code === code && m.role === role && m.availableTiers.includes("province") &&
    (!params["missionDefId"] || m.id === params["missionDefId"]) &&
    (m.locationScope ?? "environ") === (location.kind === "orbit" ? "orbit_prisoner" : "environ"));
  if (!def || !planetId || (location.kind === "environ" && !environ))
    return { eligible: false, reasons: ["Mission unavailable here."], bonusDraws: 0, drawLimit: 0, minLetters: 1, maxLetters: 1 };
  const reasons: string[] = [];
  const enforceRescueLimit = context.ruleset.config.corrections?.enforceSingleOrbitalRescuePerOrbit === true;
  if (location.kind === "orbit" && enforceRescueLimit && board.province.planets?.[planetId]?.orbitalRescueUsedThisPhase)
    reasons.push("Rescue already attempted in this orbit.");
  if (!params["groupId"] && (location.kind !== "orbit" || enforceRescueLimit) && Object.values(board.missionGroups).some(g => !g.aborted && g.missionCode === code &&
      g.role === role && (location.kind === "orbit" ? g.location?.kind === "orbit" && g.location.planetId === planetId
        : g.environId === environId))) reasons.push("Duplicate mission.");
  const members = ids.filter(id => {
    const op = board.operatives[id];
    return op?.role === role && op.lane === "mission_stack" && !op.disabledThisPhase &&
      (location.kind === "orbit" ? op.planetId === planetId : op.environId === environId);
  });
  if (!isCamp && (!members.length || members.length !== ids.length)) reasons.push("Invalid mission group.");
  if (isCamp && (!environId || !def.allowedForCamp || !isInsurgentCampUsable(state, environId))) reasons.push("Camp unavailable.");
  const ctx = { ruleContext: context, actorRole: role, missionCode: code, memberIds: members, planetId,
    actorKind: isCamp ? "camp" as const : "operative_group" as const,
    ...(Array.isArray(params["coAssignedCodesInEnviron"]) && { coAssignedCodesInEnviron: params["coAssignedCodesInEnviron"] }),
    ...(environId ? { environId } : {}), ...(members[0] ? { actorOperativeId: members[0] } : {}),
    ...(params["groupId"] ? { groupId: String(params["groupId"]) } : {}) };
  for (const cond of def.assignPrerequisites) if (!evaluateCondition(cond, state, ctx)) reasons.push(cond.kind);
  const selectedModes = campaign.possessions.possessions.flatMap(p => {
    if (!items.includes(p.id)) return [];
    const selection = resolveEligibleDeclaredMissionMode(state, p.id, ctx);
    return selection ? [selection] : [];
  });
  let itemDelta = 0;
  let groupDelta = Number(params["bonusDrawDelta"] ?? 0);
  const stats = selectedModes.flatMap(({ mode, owner }) => mode.effects.flatMap(e => {
    if (e.kind === "modify_bonus_draws") {
      if (mode.trigger === "passive") itemDelta += e.delta;
      else if (!params["freeze"]) groupDelta = accumulateGroupBonusDrawDelta(groupDelta, e.delta);
    }
    if (e.kind !== "modify_stat" || (e.missionCodeFilter && !e.missionCodeFilter.includes(code))) return [];
    if (e.stat === "mission_bonus_draws") itemDelta += e.delta;
    return [{ owner, effect: e }];
  }));
  let homeDelta = 0;
  const locations = Object.fromEntries(Object.values(board.operatives).map(o => [o.id,
    o.lane !== "military_stack" && o.lane !== "mission_stack" ? null :
    o.environId ? { kind: "environ" as const, environId: o.environId } :
      o.planetId ? { kind: "orbit" as const, planetId: o.planetId } : null]));
  const participants = members.flatMap(id => {
    const op = board.operatives[id]!;
    const character = findCharacterDef(campaign, id);
    if (!character) return [];
    homeDelta += computeHomeworldRoyaltyBonus({ missionCode: code, planetId,
      homePlanetIds: character.homePlanetIds ?? [], royalHomePlanetIds: character.royalHomePlanetIds ?? [] }).missionDrawDelta;
    const modifiers = stats.filter(m => m.owner === id || m.effect.appliesTo === "owner_force").map(m => m.effect);
    return [{ id, op, character, traits: character.traits ?? [], modifiers,
      context: { location, locations, environType: environ?.environType ?? null, loyalty: board.planets[planetId]?.loyalty ?? 0 },
      activeModifiers: [...op.activeModifiers, ...modifiers] }];
  });
  const maxGroupStat = (stat: StatKey) => Math.max(0, ...participants.map(({ op, character, modifiers }) =>
    getEffectiveOperativeStat(op, character, stat, { missionCode: code }) +
      evaluateOperativeTraits({ tier: "province", role, missionCode: code, stat, trigger: "on_declare_mission",
        participants: participants.filter(p => p.id === op.id), appliesTo: "owner" }).delta +
      modifiers.reduce((n, m) => n + (m.stat === stat ? m.delta : 0), 0)));
  const diplomacy = code === "D" && environId ? Object.values(board.province.sovereigns ?? {})
    .reduce((n, s) => n + sovereignDiplomacyDrawDelta(s, role, environId), 0) : 0;
  const pilot = participants.find(p => p.op.transportId && board.transports[p.op.transportId]?.ownerOperativeId === p.id);
  const ship = pilot?.op.transportId ? board.transports[pilot.op.transportId] : undefined;
  const transport = ship && findTransportDef(campaign, ship.id);
  const nav = pilot ? getEffectiveOperativeStat(pilot.op, pilot.character, "navigation") +
    evaluateOperativeTraits({ tier: "province", role, trigger: "passive", stat: "navigation", participants: [pilot] }).delta : 0;
  if (location.kind === "orbit" && (!transport || !ship || ship.zone !== "in_orbit" || ship.planetId !== planetId ||
    ship.role !== role || ship.ownerOperativeId !== pilot?.id || ship.damaged || nav < 2 || transport.passengers < members.length + 1))
    reasons.push("Ineligible rescue transport.");
  if (location.kind === "orbit" && !evaluateCondition({ kind: "friendly_prisoner_in_orbit" }, state, ctx))
    reasons.push("No friendly orbital prisoner.");
  const rawBonusDraws = env?.missionPhaseFlags.blockBonusDraws ? 0 : resolveEffectiveMissionBonusDraws(def,
    { role, isCamp, groupSize: members.length, loyalty: board.planets[planetId]?.loyalty ?? 0,
      coupRating: environ?.coupRating ?? null, maxGroupStat, extraBonusDraws: env?.missionPhaseFlags.extraBonusDraws ?? 0,
      ...(transport && nav > 0 ? { evasion: computeTransportEvasion(transport.maneuver, nav, transport.ignorePilotNavCap),
        transportOffense: transport.offense ?? 0 } : {}) }, participants, homeDelta, diplomacy, itemDelta, groupDelta);
  return { eligible: !reasons.length, reasons, ...(params["freeze"] === true && { rawBonusDraws, selectedModes }), bonusDraws: Math.max(0, rawBonusDraws),
    drawLimit: location.kind === "orbit" ? 0 : environ!.size,
    minLetters: resolveEffectiveMissionMinLetters(def, board, environId ?? "", campaign), maxLetters: def.maxLetters };
}
