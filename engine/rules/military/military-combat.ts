import type { Effect } from "../../core/campaign.js";
import { compareOrdinal } from "../../core/canonical.js";
import { resolveCharacterDefById } from "../../core/character-resolve.js";
import type {
  LossAllocationFrame,
  MilitaryCombatFrame,
  OperativeCombatFrame,
} from "../../core/frames.js";
import type {
  ActualController,
  EntityId,
  EnvironId,
  GrantId,
  MissionCode,
  OperativeId,
  PlanetId,
  PossessionId,
  Role,
  UnitId,
} from "../../core/ids.js";
import { rollDieRouted } from "../../core/rng-adapter.js";
import type { GameState, MissionGroupState, OperativeState, StarSystemBoardState, UnitState } from "../../core/state.js";
import {
  effectiveUnitEnvironAffinity,
  resolveEffectiveUnitTemplate,
  type EffectiveUnitTemplate,
} from "../../core/unit-resolve.js";
import type { FrameHandler, HandlerServices } from "../contracts.js";
import {
  addRevealGrant as addNonMutatingRevealGrant,
  byCreation,
  dispatchProvinceAbort,
  hasSurvivingMissionGroupMember,
  pruneDanglingRevealGrants,
} from "../effects/helpers.js";
import { executeEffects } from "../effects/interpreter.js";
import type { EffectChoices, EffectExecutionResult } from "../effects/types.js";
import {
  addRevealGrant,
  allocateFrameId,
  appendDomainEvent,
  applyMissionStackContagion,
  computeMaxFeasibleLossRemoval,
  eliminateUnitWithReveal,
  expireRevealGrants,
  findCharacterDef,
  findEnvironDef,
  findUnitTemplate,
  getOnMapUnitsInEnviron,
  getOperativesInEnviron,
  getUnitEnvironStrength,
  makePrompt,
  opponentOf,
  requireBoard,
  sumUnitsStrength,
} from "../politics/state-helpers.js";
import { activatePossessionMode, canActivatePossessionMode } from "../possessions/activation.js";
import { returnToProvincePool } from "../province/economy.js";
import { computeHomeworldRoyaltyBonus } from "../province/sovereigns-and-repair.js";
import type { ProvinceBoard, ProvinceEconomyState } from "../province/types.js";
import { provinceLossMultiplier } from "../queries/province-queries.js";
import {
  buildMilitaryCombatProfile,
  lookupMilitaryCrtCell,
} from "../tables/military-crt.js";
import { lookupSquadProfile } from "../tables/squad.js";
import {
  resolveUnitDependentSquadProfile,
  type SquadGeneratorCandidate,
} from "../variants/combat-and-operatives.js";
import { resolveVariants } from "../variants/resolver.js";

interface RuntimeProvinceSovereign {
  readonly status?: "unsummoned" | "summoned" | "assassinated" | "removed";
  readonly controller?: Role | null;
  readonly location?:
    | { readonly kind: "environ"; readonly environId: EnvironId }
    | { readonly kind: "orbit"; readonly planetId: PlanetId };
  readonly currentMilitaryUnitId?: UnitId | null;
  readonly orbitalStackKind?: "unintercepted" | "interception" | null;
  readonly movedThisTurn?: boolean;
  readonly performedActiveActionThisTurn?: boolean;
  readonly wounds?: number;
  readonly detected?: boolean;
}

function getProvinceSovereignsMap(
  board: StarSystemBoardState,
): Readonly<Record<string, RuntimeProvinceSovereign>> | undefined {
  return board.province?.sovereigns as Readonly<Record<string, RuntimeProvinceSovereign>> | undefined;
}

function resolveEffUnitTemplate(
  campaign: Parameters<typeof findUnitTemplate>[0],
  templateId: string,
  isProvince: boolean,
): EffectiveUnitTemplate | undefined {
  const tpl = findUnitTemplate(campaign, templateId);
  if (tpl === undefined) return undefined;
  return isProvince ? resolveEffectiveUnitTemplate(tpl, "province") : tpl;
}

interface PartitionedGroundUnits {
  readonly ordinary: readonly UnitState[];
  readonly specialists: readonly UnitState[];
  readonly effectiveStrengthBig: bigint;
  readonly hasOrdinary: boolean;
  readonly hasElite: boolean;
}

function partitionGroundUnits(
  units: readonly UnitState[],
  campaign: Parameters<typeof findUnitTemplate>[0],
  isProvince: boolean,
): PartitionedGroundUnits {
  if (!isProvince) {
    return {
      ordinary: units,
      specialists: [],
      effectiveStrengthBig: BigInt(sumUnitsStrength(units, campaign)),
      hasOrdinary: units.length > 0,
      hasElite: false,
    };
  }
  const ordinary: UnitState[] = [];
  const specialists: UnitState[] = [];
  let ordinaryStrBig = 0n;
  let specialistStrBig = 0n;
  let hasElite = false;
  for (const u of units) {
    const eff = resolveEffUnitTemplate(campaign, u.templateId, true);
    if (eff === undefined) continue;
    if (eff.unitClass === "specialist_ambush") {
      specialists.push(u);
      specialistStrBig += BigInt(Math.max(0, eff.environCombat));
    } else if (eff.environCombat > 0) {
      ordinary.push(u);
      ordinaryStrBig += BigInt(eff.environCombat);
      if (eff.unitClass === "elite") {
        hasElite = true;
      }
    }
  }
  return {
    ordinary,
    specialists,
    effectiveStrengthBig: ordinary.length > 0 ? ordinaryStrBig : specialistStrBig,
    hasOrdinary: ordinary.length > 0,
    hasElite,
  };
}

function findEligibleLeadersInEnviron(
  state: GameState,
  campaign: Parameters<typeof findCharacterDef>[0],
  environId: EnvironId,
  role: Role,
): OperativeId[] {
  const board = requireBoard(state);
  const isProvince = board.province !== undefined;
  const opLeaders = getOperativesInEnviron(board, environId, role)
    .filter((op) => {
      if (op.lane !== "military_stack" && op.lane !== "mission_stack") {
        return false;
      }
      if (op.disabledThisPhase) {
        return false;
      }
      if (isProvince) {
        const def = resolveCharacterDefById(campaign, op.id);
        return def !== undefined && (def.groundLeadership ?? def.leadership) >= 1;
      }
      const def = findCharacterDef(campaign, op.id);
      return def !== undefined && def.leadership >= 1;
    })
    .map((op) => op.id);

  if (!isProvince) {
    return opLeaders;
  }

  const sovs = getProvinceSovereignsMap(board);
  if (sovs === undefined) {
    return opLeaders;
  }
  const sovLeaders: OperativeId[] = [];
  for (const [sovId, sov] of Object.entries(sovs)) {
    if (
      sov.status === "summoned" &&
      sov.controller === role &&
      sov.location?.kind === "environ" &&
      sov.location.environId === environId
    ) {
      const sovDef = campaign.sovereigns?.find((s) => s.id === sovId);
      if (sovDef !== undefined && (sovDef.groundLeadership ?? 0) >= 1) {
        sovLeaders.push(sovId);
      }
    }
  }
  sovLeaders.sort(compareOrdinal);
  return [...opLeaders, ...sovLeaders];
}

function computeEffectiveGroundLeadershipBigInt(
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
  const sovs = getProvinceSovereignsMap(board);
  if (sovs !== undefined && Object.hasOwn(sovs, leaderId) && board.operatives[leaderId] === undefined) {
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

interface PendingMilitaryAbort {
  readonly groupId: EntityId;
  readonly role: Role;
  readonly missionCode: MissionCode;
  readonly environId: EnvironId;
  readonly memberIds: readonly OperativeId[];
  readonly promptKind: "event.chooseOption" | "missions.chooseTarget" | "reward.assign";
  readonly remainingEffects: readonly Effect[];
  readonly boundBaseController?: ActualController;
  readonly remainingAbortGroupIds: readonly EntityId[];
  readonly resumeStage: MilitaryCombatFrame["declarationStage"];
  readonly resumeLeaderStep?: string;
}

function buildAbortPromptStep(
  res: EffectExecutionResult,
  frame: MilitaryCombatFrame,
  group: Pick<MissionGroupState, "id" | "role" | "missionCode" | "environId" | "memberIds">,
  remainingAbortGroupIds: readonly EntityId[],
  resumeStage: MilitaryCombatFrame["declarationStage"],
  resumeLeaderStep: string | undefined,
): ReturnType<FrameHandler<"military_combat">> | null {
  const chooseOpt = res.sideEffects.find((se) => se.kind === "choose_option_prompt");
  if (chooseOpt !== undefined && chooseOpt.kind === "choose_option_prompt") {
    const prompted = makePrompt(res.state, chooseOpt.chooserRole, "event.chooseOption", {
      frameId: frame.frameId,
      environId: group.environId,
      groupId: group.id,
      missionCode: group.missionCode,
      continuationStage: "abort",
      options: chooseOpt.options,
    });
    const pendingAbort: PendingMilitaryAbort = {
      groupId: group.id,
      role: group.role,
      missionCode: group.missionCode,
      environId: group.environId,
      memberIds: group.memberIds,
      promptKind: "event.chooseOption",
      remainingEffects: res.remainingEffects ?? [],
      ...(res.boundBaseController !== undefined ? { boundBaseController: res.boundBaseController } : {}),
      remainingAbortGroupIds,
      resumeStage,
      ...(resumeLeaderStep !== undefined ? { resumeLeaderStep } : {}),
    };
    return {
      state: prompted.state,
      step: {
        kind: "await",
        frame: {
          ...frame,
          frozenInputs: { ...(frame.frozenInputs ?? {}), pendingAbort },
        },
        decision: { mode: "single", prompt: prompted.prompt },
      },
    };
  }

  const chooseTarget = res.sideEffects.find((se) => se.kind === "choose_target_prompt");
  if (chooseTarget !== undefined && chooseTarget.kind === "choose_target_prompt") {
    const prompted = makePrompt(res.state, chooseTarget.chooserRole, "missions.chooseTarget", {
      frameId: frame.frameId,
      environId: group.environId,
      groupId: group.id,
      missionCode: group.missionCode,
      continuationStage: "abort",
      targetKind: chooseTarget.targetKind,
      eligibleTargetIds: chooseTarget.eligibleTargetIds,
      ...(chooseTarget.requiredCount !== undefined ? { requiredCount: chooseTarget.requiredCount } : {}),
      ...(chooseTarget.subvertOptions !== undefined ? { subvertOptions: chooseTarget.subvertOptions } : {}),
    });
    const pendingAbort: PendingMilitaryAbort = {
      groupId: group.id,
      role: group.role,
      missionCode: group.missionCode,
      environId: group.environId,
      memberIds: group.memberIds,
      promptKind: "missions.chooseTarget",
      remainingEffects: res.remainingEffects ?? [],
      ...(res.boundBaseController !== undefined ? { boundBaseController: res.boundBaseController } : {}),
      remainingAbortGroupIds,
      resumeStage,
      ...(resumeLeaderStep !== undefined ? { resumeLeaderStep } : {}),
    };
    return {
      state: prompted.state,
      step: {
        kind: "await",
        frame: {
          ...frame,
          frozenInputs: { ...(frame.frozenInputs ?? {}), pendingAbort },
        },
        decision: { mode: "single", prompt: prompted.prompt },
      },
    };
  }

  const rewardNext = res.sideEffects.find((se) => se.kind === "reward_assign_prompt");
  if (rewardNext !== undefined && rewardNext.kind === "reward_assign_prompt") {
    const prompted = makePrompt(res.state, rewardNext.chooserRole, "reward.assign", {
      frameId: frame.frameId,
      environId: group.environId,
      continuationStage: "abort",
      possessionId: rewardNext.possessionId,
      eligibleOperativeIds: rewardNext.eligibleOperativeIds,
    });
    const pendingAbort: PendingMilitaryAbort = {
      groupId: group.id,
      role: group.role,
      missionCode: group.missionCode,
      environId: group.environId,
      memberIds: group.memberIds,
      promptKind: "reward.assign",
      remainingEffects: res.remainingEffects ?? [],
      ...(res.boundBaseController !== undefined ? { boundBaseController: res.boundBaseController } : {}),
      remainingAbortGroupIds,
      resumeStage,
      ...(resumeLeaderStep !== undefined ? { resumeLeaderStep } : {}),
    };
    return {
      state: prompted.state,
      step: {
        kind: "await",
        frame: {
          ...frame,
          frozenInputs: { ...(frame.frozenInputs ?? {}), pendingAbort },
        },
        decision: { mode: "single", prompt: prompted.prompt },
      },
    };
  }

  return null;
}

function resumeFrameAfterAbort(
  frame: MilitaryCombatFrame,
  resumeStage: MilitaryCombatFrame["declarationStage"],
  resumeLeaderStep: string | undefined,
): MilitaryCombatFrame {
  const { pendingAbort: _omit, ...restFrozen } = frame.frozenInputs ?? {};
  const nextFrozen: Record<string, unknown> = {
    ...restFrozen,
    ...(resumeLeaderStep !== undefined ? { leaderStep: resumeLeaderStep } : {}),
  };
  return {
    ...frame,
    ...(resumeStage === "select_environ" ? { currentEnvironId: null } : {}),
    declarationStage: resumeStage,
    frozenInputs: Object.keys(nextFrozen).length > 0 ? nextFrozen : null,
  };
}

function processProvinceAbortQueue(
  state: GameState,
  frame: MilitaryCombatFrame,
  services: HandlerServices,
  groupIds: readonly EntityId[],
  resumeStage: MilitaryCombatFrame["declarationStage"],
  resumeLeaderStep: string | undefined,
): ReturnType<FrameHandler<"military_combat">> {
  let nextState = state;
  for (let i = 0; i < groupIds.length; i += 1) {
    const gId = groupIds[i]!;
    const curBoard = requireBoard(nextState);
    const group = curBoard.missionGroups[gId];
    if (group === undefined || group.aborted || group.completed || group.banked) {
      continue;
    }
    const res = dispatchProvinceAbort(
      nextState,
      group,
      { ruleContext: services.context, actorRole: group.role },
      false,
    );
    nextState = res.state;
    const awaited = buildAbortPromptStep(
      res,
      frame,
      group,
      groupIds.slice(i + 1),
      resumeStage,
      resumeLeaderStep,
    );
    if (awaited !== null) {
      return awaited;
    }
  }
  return {
    state: nextState,
    step: {
      kind: "continue",
      frame: resumeFrameAfterAbort(frame, resumeStage, resumeLeaderStep),
    },
  };
}

/**
 * Transfers a named leader from `mission_stack` to `military_stack` (RUL-07 / RUL-15).
 * On Province, summoned sovereigns update `board.province.sovereigns[leaderId]`
 * (`performedActiveActionThisTurn`, `currentMilitaryUnitId`) without touching `board.operatives`.
 * If an operative belonged to an active MissionGroup (e.g. during Rebellion Combat per RUL-15),
 * removes them from that MissionGroup and aborts it if 0 operatives remain (via centralized
 * `dispatchProvinceAbort` on Province so genuine abort effects and choices run).
 */
function assignLeaderToMilitaryStack(
  state: GameState,
  leaderId: OperativeId,
  environId: EnvironId,
  role: Role,
): { readonly state: GameState; readonly emptiedGroupIds: readonly EntityId[] } {
  const board = requireBoard(state);
  const isProvince = board.province !== undefined;
  const sovs = getProvinceSovereignsMap(board);
  if (
    isProvince &&
    sovs !== undefined &&
    Object.hasOwn(sovs, leaderId) &&
    board.operatives[leaderId] === undefined
  ) {
    const sov = sovs[leaderId]!;
    const friendlyUnits = getOnMapUnitsInEnviron(board, environId, role);
    const currentStillValid =
      sov.currentMilitaryUnitId !== undefined &&
      sov.currentMilitaryUnitId !== null &&
      friendlyUnits.some((u) => u.id === sov.currentMilitaryUnitId);
    const targetUnitId = currentStillValid
      ? sov.currentMilitaryUnitId!
      : (friendlyUnits[0]?.id ?? null);
    const nextSovs: Record<string, RuntimeProvinceSovereign> = {
      ...sovs,
      [leaderId]: {
        ...sov,
        performedActiveActionThisTurn: true,
        currentMilitaryUnitId: targetUnitId,
      },
    };
    return {
      state: {
        ...state,
        board: {
          ...board,
          province: {
            ...board.province,
            sovereigns: nextSovs,
          },
        },
      },
      emptiedGroupIds: [],
    };
  }

  const op = board.operatives[leaderId];
  if (op === undefined) {
    return { state, emptiedGroupIds: [] };
  }
  const nextOps: Record<OperativeId, OperativeState> = {
    ...board.operatives,
    [leaderId]: {
      ...op,
      lane: "military_stack",
      actedThisTurn: true,
    },
  };

  // RUL-15: detach from any active MissionGroup and abort if empty
  const nextGroups: Record<EntityId, MissionGroupState> = { ...board.missionGroups };
  let groupsChanged = false;
  const emptiedGroups: MissionGroupState[] = [];
  for (const [gId, group] of Object.entries(board.missionGroups)) {
    if (!group.completed && !group.aborted && group.memberIds.includes(leaderId)) {
      const remaining = group.memberIds.filter((id) => id !== leaderId);
      nextGroups[gId] = {
        ...group,
        memberIds: remaining,
        // On Province, leave aborted: false so dispatchProvinceAbort executes genuine abort effects.
        aborted: !isProvince && remaining.length === 0 ? true : group.aborted,
      };
      if (isProvince && remaining.length === 0 && !group.isCamp && !group.banked) {
        emptiedGroups.push(group);
      }
      groupsChanged = true;
    }
  }
  emptiedGroups.sort(byCreation);

  return {
    state: {
      ...state,
      board: {
        ...board,
        operatives: nextOps,
        missionGroups: groupsChanged ? nextGroups : board.missionGroups,
      },
    },
    emptiedGroupIds: emptiedGroups.map((g) => g.id),
  };
}

function getAttachedSovereignIdsInEnviron(
  board: StarSystemBoardState,
  environId: EnvironId,
  role: Role,
): EntityId[] {
  const sovs = getProvinceSovereignsMap(board);
  if (sovs === undefined) return [];
  const attached: EntityId[] = [];
  for (const [sovId, sov] of Object.entries(sovs)) {
    if (
      sov.status === "summoned" &&
      sov.controller === role &&
      sov.location?.kind === "environ" &&
      sov.location.environId === environId &&
      sov.currentMilitaryUnitId !== undefined &&
      sov.currentMilitaryUnitId !== null
    ) {
      attached.push(sovId);
    }
  }
  attached.sort(compareOrdinal);
  return attached;
}

function detachSovereignsFromMilitary(
  state: GameState,
  sovereignIds: readonly EntityId[],
): GameState {
  if (sovereignIds.length === 0) return state;
  const board = requireBoard(state);
  const sovs = getProvinceSovereignsMap(board);
  if (board.province === undefined || sovs === undefined) return state;
  let changed = false;
  const nextSovs: Record<string, RuntimeProvinceSovereign> = { ...sovs };
  for (const sovId of sovereignIds) {
    const sov = nextSovs[sovId];
    if (sov !== undefined && sov.currentMilitaryUnitId !== null && sov.currentMilitaryUnitId !== undefined) {
      nextSovs[sovId] = { ...sov, currentMilitaryUnitId: null };
      changed = true;
    }
  }
  if (!changed) return state;
  return {
    ...state,
    board: {
      ...board,
      province: {
        ...board.province,
        sovereigns: nextSovs,
      },
    },
  };
}

/**
 * Handles `MilitaryCombatFrame` (SS-MIL-01..09):
 * - Attack declaration order (Phasing chooses Environ order; Phasing declares attack, else Non-Phasing).
 * - Leader naming order: Attacker first, then Defender (RUL-07; mission_stack -> military_stack transfer).
 * - Reveal grant creation & expiry (honoring `keepMobileRevealed`).
 * - Simultaneous CRT losses via `LossAllocationFrame` (`RUL-21`).
 * - Post-elimination `OperativeCombatFrame` (`source: "squad"`) push when one side is totally eliminated
 *   and opponent has surviving strength > 0; skipped on mutual elimination (moving survivors to `mission_stack`).
 */
export const militaryCombatFrameHandler: FrameHandler<"military_combat"> = (
  state,
  frame,
  services,
  input,
) => {
  const board = requireBoard(state);
  const isProvince = board.province !== undefined;
  const campaign = services.context.campaign;
  const config = services.context.ruleset.config;
  const isRebellionCombat = frame.frozenInputs?.["isRebellionCombat"] === true;

  // Resume interrupted Province abort choice (preserving save/restore continuity)
  if (isProvince && frame.frozenInputs?.["pendingAbort"] !== undefined) {
    const pendingAbort = frame.frozenInputs["pendingAbort"] as PendingMilitaryAbort;
    if (input.kind !== "action" || input.action.kind !== pendingAbort.promptKind) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    const payload = input.action.payload;
    let choices: EffectChoices = {};
    if (pendingAbort.promptKind === "event.chooseOption") {
      const optionId = payload["optionId"];
      if (typeof optionId !== "string" || optionId.length === 0) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      choices = { chosenOptionId: optionId };
    } else if (pendingAbort.promptKind === "missions.chooseTarget") {
      const targetId = payload["targetId"] as string | undefined;
      const unitIds =
        (payload["unitIds"] as readonly UnitId[] | undefined) ??
        (targetId !== undefined ? [targetId as UnitId] : undefined);
      const operativeIds =
        (payload["operativeIds"] as readonly OperativeId[] | undefined) ??
        (targetId !== undefined ? [targetId as OperativeId] : undefined);
      choices = {
        ...(unitIds !== undefined ? { chosenUnitIds: unitIds } : {}),
        ...(operativeIds !== undefined ? { chosenOperativeIds: operativeIds } : {}),
      };
    } else if (pendingAbort.promptKind === "reward.assign") {
      const operativeId = payload["operativeId"] as OperativeId | undefined;
      if (operativeId === undefined) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      choices = { chosenTargetOperativeId: operativeId };
    }
    const res = executeEffects(pendingAbort.remainingEffects, state, {
      ruleContext: services.context,
      actorRole: pendingAbort.role,
      groupId: pendingAbort.groupId,
      missionCode: pendingAbort.missionCode,
      environId: pendingAbort.environId,
      memberIds: pendingAbort.memberIds,
      ...(pendingAbort.boundBaseController !== undefined
        ? { boundBaseController: pendingAbort.boundBaseController }
        : {}),
      choices,
      deferPlayerChoices: true,
    });
    const chained = buildAbortPromptStep(
      res,
      frame,
      {
        id: pendingAbort.groupId,
        role: pendingAbort.role,
        missionCode: pendingAbort.missionCode,
        environId: pendingAbort.environId,
        memberIds: pendingAbort.memberIds,
      },
      pendingAbort.remainingAbortGroupIds,
      pendingAbort.resumeStage,
      pendingAbort.resumeLeaderStep,
    );
    if (chained !== null) {
      return chained;
    }
    return processProvinceAbortQueue(
      res.state,
      frame,
      services,
      pendingAbort.remainingAbortGroupIds,
      pendingAbort.resumeStage,
      pendingAbort.resumeLeaderStep,
    );
  }

  // Stage 1: Select next Environ
  if (frame.declarationStage === "select_environ") {
    const validRemaining = frame.remainingEnvironIds.filter((envId) => {
      const ins = getOnMapUnitsInEnviron(board, envId, "insurgent");
      const heg = getOnMapUnitsInEnviron(board, envId, "hegemony");
      if (!isProvince) {
        return ins.length > 0 && heg.length > 0;
      }
      const insPart = partitionGroundUnits(ins, campaign, true);
      const hegPart = partitionGroundUnits(heg, campaign, true);
      if (insPart.effectiveStrengthBig <= 0n || hegPart.effectiveStrengthBig <= 0n) {
        return false;
      }
      return isRebellionCombat ? insPart.hasOrdinary : (insPart.hasOrdinary || hegPart.hasOrdinary);
    });

    if (validRemaining.length === 0) {
      return {
        state,
        step: {
          kind: "complete",
          result: {
            frameId: frame.frameId,
            kind: "military_combat",
            status: "completed",
            payload: {},
          },
        },
      };
    }

    if (input.kind === "action" && input.action.kind === "combat.order") {
      const chosen = input.action.payload["environId"] as EnvironId;
      if (!validRemaining.includes(chosen)) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      const nextFrame: MilitaryCombatFrame = {
        ...frame,
        remainingEnvironIds: validRemaining.filter((id) => id !== chosen),
        currentEnvironId: chosen,
        declarationStage: isRebellionCombat ? "name_leaders" : "phasing_declare",
        attackerRole: isRebellionCombat ? "insurgent" : null,
        attackerLeaderId: null,
        defenderLeaderId: null,
        revealGrantIds: [],
        frozenInputs: isRebellionCombat ? { isRebellionCombat: true } : null,
        rolledLosses: null,
      };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }

    if (validRemaining.length === 1) {
      const only = validRemaining[0]!;
      const nextFrame: MilitaryCombatFrame = {
        ...frame,
        remainingEnvironIds: [],
        currentEnvironId: only,
        declarationStage: isRebellionCombat ? "name_leaders" : "phasing_declare",
        attackerRole: isRebellionCombat ? "insurgent" : null,
        attackerLeaderId: null,
        defenderLeaderId: null,
        revealGrantIds: [],
        frozenInputs: isRebellionCombat ? { isRebellionCombat: true } : null,
        rolledLosses: null,
      };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }

    const prompted = makePrompt(state, frame.phasingRole, "combat.order", {
      eligibleEnvironIds: validRemaining,
    });
    return {
      state: prompted.state,
      step: {
        kind: "await",
        frame: { ...frame, remainingEnvironIds: validRemaining },
        decision: { mode: "single", prompt: prompted.prompt },
      },
    };
  }

  const environId = frame.currentEnvironId;
  if (environId === null) {
    return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
  }

  // Stage 2: Phasing declares attack
  if (frame.declarationStage === "phasing_declare") {
    const phasingCanAttack = !isProvince || (() => {
      const pPart = partitionGroundUnits(getOnMapUnitsInEnviron(board, environId, frame.phasingRole), campaign, true);
      const oPart = partitionGroundUnits(getOnMapUnitsInEnviron(board, environId, opponentOf(frame.phasingRole)), campaign, true);
      return pPart.hasOrdinary && pPart.effectiveStrengthBig > 0n && oPart.effectiveStrengthBig > 0n;
    })();

    if (input.kind === "action" && input.action.kind === "combat.declare") {
      const attack = input.action.payload["attack"] === true;
      if (attack) {
        if (!phasingCanAttack) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        const nextFrame: MilitaryCombatFrame = {
          ...frame,
          attackerRole: frame.phasingRole,
          declarationStage: "name_leaders",
        };
        return { state, step: { kind: "continue", frame: nextFrame } };
      }
      const nextFrame: MilitaryCombatFrame = {
        ...frame,
        declarationStage: "non_phasing_declare",
      };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }

    if (!phasingCanAttack) {
      const nextFrame: MilitaryCombatFrame = {
        ...frame,
        declarationStage: "non_phasing_declare",
      };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }

    const prompted = makePrompt(state, frame.phasingRole, "combat.declare", {
      environId,
      declaringRole: frame.phasingRole,
    });
    return {
      state: prompted.state,
      step: {
        kind: "await",
        frame,
        decision: { mode: "single", prompt: prompted.prompt },
      },
    };
  }

  // Stage 3: Non-Phasing declares attack
  if (frame.declarationStage === "non_phasing_declare") {
    const nonPhasing = opponentOf(frame.phasingRole);
    const nonPhasingCanAttack = !isProvince || (() => {
      const npPart = partitionGroundUnits(getOnMapUnitsInEnviron(board, environId, nonPhasing), campaign, true);
      const pPart = partitionGroundUnits(getOnMapUnitsInEnviron(board, environId, frame.phasingRole), campaign, true);
      return npPart.hasOrdinary && npPart.effectiveStrengthBig > 0n && pPart.effectiveStrengthBig > 0n;
    })();

    if (input.kind === "action" && input.action.kind === "combat.declare") {
      const attack = input.action.payload["attack"] === true;
      if (attack) {
        if (!nonPhasingCanAttack) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        const nextFrame: MilitaryCombatFrame = {
          ...frame,
          attackerRole: nonPhasing,
          declarationStage: "name_leaders",
        };
        return { state, step: { kind: "continue", frame: nextFrame } };
      }
      // Neither side attacks in this Environ -> move to next Environ
      const nextFrame: MilitaryCombatFrame = {
        ...frame,
        currentEnvironId: null,
        declarationStage: "select_environ",
      };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }

    if (!nonPhasingCanAttack) {
      const nextFrame: MilitaryCombatFrame = {
        ...frame,
        currentEnvironId: null,
        declarationStage: "select_environ",
      };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }

    const prompted = makePrompt(state, nonPhasing, "combat.declare", {
      environId,
      declaringRole: nonPhasing,
    });
    return {
      state: prompted.state,
      step: {
        kind: "await",
        frame,
        decision: { mode: "single", prompt: prompted.prompt },
      },
    };
  }

  const attackerRole = frame.attackerRole ?? frame.phasingRole;
  const defenderRole = opponentOf(attackerRole);

  // Stage 4: Name Leaders (RUL-07: Attacker first, then Defender)
  if (frame.declarationStage === "name_leaders") {
    const leaderStep = (frame.frozenInputs?.["leaderStep"] as string | undefined) ?? "attacker";

    if (leaderStep === "attacker") {
      const eligible = findEligibleLeadersInEnviron(state, campaign, environId, attackerRole);
      if (input.kind === "action" && input.action.kind === "combat.nameLeader") {
        const leaderId = (input.action.payload["leaderId"] as OperativeId | null | undefined) ?? null;
        if (leaderId !== null && !eligible.includes(leaderId)) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        const assigned =
          leaderId !== null
            ? assignLeaderToMilitaryStack(state, leaderId, environId, attackerRole)
            : { state, emptiedGroupIds: [] as readonly EntityId[] };
        const nextFrame: MilitaryCombatFrame = {
          ...frame,
          attackerLeaderId: leaderId,
          frozenInputs: { ...(frame.frozenInputs ?? {}), leaderStep: "defender" },
        };
        if (isProvince && assigned.emptiedGroupIds.length > 0) {
          return processProvinceAbortQueue(
            assigned.state,
            nextFrame,
            services,
            assigned.emptiedGroupIds,
            "name_leaders",
            "defender",
          );
        }
        return { state: assigned.state, step: { kind: "continue", frame: nextFrame } };
      }

      if (eligible.length === 0) {
        const nextFrame: MilitaryCombatFrame = {
          ...frame,
          attackerLeaderId: null,
          frozenInputs: { ...(frame.frozenInputs ?? {}), leaderStep: "defender" },
        };
        return { state, step: { kind: "continue", frame: nextFrame } };
      }

      const prompted = makePrompt(state, attackerRole, "combat.nameLeader", {
        environId,
        side: "attacker",
        eligibleLeaderIds: eligible,
      });
      return {
        state: prompted.state,
        step: {
          kind: "await",
          frame,
          decision: { mode: "single", prompt: prompted.prompt },
        },
      };
    }

    if (leaderStep === "defender") {
      const eligible = findEligibleLeadersInEnviron(state, campaign, environId, defenderRole);
      if (input.kind === "action" && input.action.kind === "combat.nameLeader") {
        const leaderId = (input.action.payload["leaderId"] as OperativeId | null | undefined) ?? null;
        if (leaderId !== null && !eligible.includes(leaderId)) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        const assigned =
          leaderId !== null
            ? assignLeaderToMilitaryStack(state, leaderId, environId, defenderRole)
            : { state, emptiedGroupIds: [] as readonly EntityId[] };
        const nextFrame: MilitaryCombatFrame = {
          ...frame,
          defenderLeaderId: leaderId,
          frozenInputs: { ...(frame.frozenInputs ?? {}), leaderStep: "item_respond" },
        };
        if (isProvince && assigned.emptiedGroupIds.length > 0) {
          return processProvinceAbortQueue(
            assigned.state,
            nextFrame,
            services,
            assigned.emptiedGroupIds,
            "name_leaders",
            "item_respond",
          );
        }
        return { state: assigned.state, step: { kind: "continue", frame: nextFrame } };
      }

      if (eligible.length === 0) {
        const nextFrame: MilitaryCombatFrame = {
          ...frame,
          defenderLeaderId: null,
          frozenInputs: { ...(frame.frozenInputs ?? {}), leaderStep: "item_respond" },
        };
        return { state, step: { kind: "continue", frame: nextFrame } };
      }

      const prompted = makePrompt(state, defenderRole, "combat.nameLeader", {
        environId,
        side: "defender",
        eligibleLeaderIds: eligible,
      });
      return {
        state: prompted.state,
        step: {
          kind: "await",
          frame,
          decision: { mode: "single", prompt: prompted.prompt },
        },
      };
    }

    // R2-P1-6: Public-predicate item.respond after leaders are named with an Insurgent operative on the planet
    if (leaderStep === "item_respond") {
      const envState = board.environs[environId];
      const planetId = envState?.planetId;
      const planet = planetId !== undefined ? board.planets[planetId] : undefined;
      const triggerKey = "military:leaders_named";

      if (input.kind === "action" && input.action.kind === "item.respond") {
        const payload = input.action.payload;
        let nextState = state;
        const optOut = payload["optOut"] === true || typeof payload["optOutTriggerKey"] === "string";
        if (optOut) {
          const keyToStore =
            typeof payload["optOutTriggerKey"] === "string"
              ? payload["optOutTriggerKey"]
              : triggerKey;
          const curBoard = requireBoard(nextState);
          const existing = curBoard.itemRespondOptOutsByRole[input.role] ?? [];
          if (!existing.includes(keyToStore)) {
            nextState = {
              ...nextState,
              board: {
                ...curBoard,
                itemRespondOptOutsByRole: {
                  ...curBoard.itemRespondOptOutsByRole,
                  [input.role]: [...existing, keyToStore],
                },
              },
            };
          }
        }

        let nextAttLeader = frame.attackerLeaderId;
        let nextDefLeader = frame.defenderLeaderId;
        if (payload["pass"] !== true) {
          const posId = payload["possessionId"] as PossessionId | undefined;
          if (posId === undefined) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const posDef = campaign.possessions.possessions.find((p) => p.id === posId);
          const requestedModeId = payload["modeId"] as string | undefined;
          const modeDef =
            requestedModeId !== undefined
              ? posDef?.modes.find((m) => m.id === requestedModeId)
              : posDef?.modes.find((m) => m.trigger === "on_activated_use" || m.trigger === "on_military_combat");
          if (modeDef === undefined) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const targetOpId = payload["targetOperativeId"] as OperativeId | undefined;
          const checkCtx = {
            trigger: modeDef.trigger,
            activeTurnRole: state.activeTurnRole ?? frame.phasingRole,
            currentPhase: "movement" as const,
            evalContext: {
              ruleContext: services.context,
              actorRole: input.role,
              environId,
              ...(planetId !== undefined ? { planetId } : {}),
            },
          };
          const elig = canActivatePossessionMode(nextState, posId, modeDef.id, checkCtx);
          if (!elig.ok) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const act = activatePossessionMode(nextState, posId, modeDef.id, checkCtx, {
            contextTag: `${frame.frameId}_leaders`,
            ...(targetOpId !== undefined ? { choices: { chosenTargetOperativeId: targetOpId } } : {}),
          });
          nextState = act.state;
          const bAfter = requireBoard(nextState);
          if (nextAttLeader !== null && bAfter.operatives[nextAttLeader]?.disabledThisPhase) {
            nextAttLeader = null;
          }
          if (nextDefLeader !== null && bAfter.operatives[nextDefLeader]?.disabledThisPhase) {
            nextDefLeader = null;
          }
        }

        const nextFrame: MilitaryCombatFrame = isProvince
          ? {
              ...frame,
              attackerLeaderId: nextAttLeader,
              defenderLeaderId: nextDefLeader,
              frozenInputs: { ...(frame.frozenInputs ?? {}), leaderStep: "determined_assault" },
            }
          : {
              ...frame,
              attackerLeaderId: nextAttLeader,
              defenderLeaderId: nextDefLeader,
              declarationStage: "resolve",
              frozenInputs: { ...(frame.frozenInputs ?? {}), leaderStep: "done" },
            };
        return { state: nextState, step: { kind: "continue", frame: nextFrame } };
      }

      const hasInsurgentOpOnPlanet =
        planet !== undefined &&
        planet.environIds.some((eid) =>
          getOperativesInEnviron(board, eid, "insurgent").some(
            (o) => (o.lane === "mission_stack" || o.lane === "military_stack") && !o.disabledThisPhase,
          ),
        );
      const anyLeaderNamed = frame.attackerLeaderId !== null || frame.defenderLeaderId !== null;
      const optedOut = (board.itemRespondOptOutsByRole["insurgent"] ?? []).includes(triggerKey);

      if (anyLeaderNamed && hasInsurgentOpOnPlanet && !optedOut) {
        const prompted = makePrompt(state, "insurgent", "item.respond", {
          frameId: frame.frameId,
          environId,
          planetId: planetId ?? null,
          attackerLeaderId: frame.attackerLeaderId,
          defenderLeaderId: frame.defenderLeaderId,
          trigger: "on_activated_use",
          triggerKey,
        });
        return {
          state: prompted.state,
          step: {
            kind: "await",
            frame,
            decision: { mode: "single", prompt: prompted.prompt },
          },
        };
      }

      const nextFrame: MilitaryCombatFrame = isProvince
        ? {
            ...frame,
            frozenInputs: { ...(frame.frozenInputs ?? {}), leaderStep: "determined_assault" },
          }
        : {
            ...frame,
            declarationStage: "resolve",
            frozenInputs: { ...(frame.frozenInputs ?? {}), leaderStep: "done" },
          };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }

    // Province Seg 6: Determined Assault declaration (after item_respond, before resolve)
    if (isProvince && leaderStep === "determined_assault") {
      const attPart = partitionGroundUnits(
        getOnMapUnitsInEnviron(board, environId, attackerRole),
        campaign,
        true,
      );
      const eligibleForDa =
        attPart.ordinary.length > 0 &&
        attPart.ordinary.every(
          (u) => (resolveEffUnitTemplate(campaign, u.templateId, true)?.environCombat ?? 0) >= 3,
        );

      if (!eligibleForDa) {
        const nextFrame: MilitaryCombatFrame = {
          ...frame,
          declarationStage: "resolve",
          frozenInputs: { ...(frame.frozenInputs ?? {}), leaderStep: "done", determinedAssault: false },
        };
        return { state, step: { kind: "continue", frame: nextFrame } };
      }

      if (input.kind === "action" && input.action.kind === "landing.determinedAssault") {
        if (input.role !== attackerRole) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        const declare = input.action.payload["declare"] === true;
        const nextFrame: MilitaryCombatFrame = {
          ...frame,
          declarationStage: "resolve",
          frozenInputs: {
            ...(frame.frozenInputs ?? {}),
            leaderStep: "done",
            determinedAssault: declare,
          },
        };
        return { state, step: { kind: "continue", frame: nextFrame } };
      }

      const prompted = makePrompt(state, attackerRole, "landing.determinedAssault", {
        environId,
        attackingUnitIds: attPart.ordinary.map((u) => u.id),
      });
      return {
        state: prompted.state,
        step: {
          kind: "await",
          frame,
          decision: { mode: "single", prompt: prompted.prompt },
        },
      };
    }
  }

  // Stage 5: Reveal units, compute CRT, roll dice, push LossAllocationFrame (RUL-21)
  if (frame.declarationStage === "resolve") {
    let nextState = state;
    const attUnits = getOnMapUnitsInEnviron(board, environId, attackerRole);
    const defUnits = getOnMapUnitsInEnviron(board, environId, defenderRole);
    const envDef = findEnvironDef(campaign, environId);
    const attPart = partitionGroundUnits(attUnits, campaign, isProvince);
    const defPart = partitionGroundUnits(defUnits, campaign, isProvince);
    if (
      envDef === undefined ||
      attUnits.length === 0 ||
      defUnits.length === 0 ||
      (isProvince && (!attPart.hasOrdinary || attPart.effectiveStrengthBig <= 0n || defPart.effectiveStrengthBig <= 0n))
    ) {
      const nextFrame: MilitaryCombatFrame = {
        ...frame,
        currentEnvironId: null,
        declarationStage: "select_environ",
      };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }

    // Create reveal grants for all concealed units participating in combat.
    // On Province, use non-mutating grant helper (leaving unit.revealed === false).
    const grantIds: GrantId[] = [];
    for (const u of [...attUnits, ...defUnits]) {
      const tpl = resolveEffUnitTemplate(campaign, u.templateId, isProvince);
      if (tpl?.hiddenStrength === true) {
        if (isProvince) {
          const granted = addNonMutatingRevealGrant(nextState, u.id, opponentOf(u.role), {
            kind: "end_of_combat",
            combatId: frame.frameId,
          });
          nextState = granted.state;
          grantIds.push(granted.grant.id);
        } else {
          const granted = addRevealGrant(nextState, u.id, opponentOf(u.role), {
            kind: "end_of_combat",
            combatId: frame.frameId,
          });
          nextState = granted.state;
          grantIds.push(granted.grantId);
        }
      }
    }

    const attStrengthBig = attPart.effectiveStrengthBig;
    const defStrengthBig = defPart.effectiveStrengthBig;
    const attStrength = Number(attStrengthBig);
    const defStrength = Number(defStrengthBig);
    const combatPlanetId = board.environs[environId]?.planetId;
    const attLeaderBig = computeEffectiveGroundLeadershipBigInt(
      nextState,
      campaign,
      frame.attackerLeaderId,
      combatPlanetId,
      "attacker",
      isProvince,
    );
    const defLeaderBig = computeEffectiveGroundLeadershipBigInt(
      nextState,
      campaign,
      frame.defenderLeaderId,
      combatPlanetId,
      "defender",
      isProvince,
    );

    const insurgentUnits = attackerRole === "insurgent" ? attUnits : defUnits;
    const insurgentMatchesEnvironType = insurgentUnits.some((u) => {
      const tpl = resolveEffUnitTemplate(campaign, u.templateId, isProvince);
      if (tpl === undefined) return false;
      return isProvince
        ? effectiveUnitEnvironAffinity(u, tpl) === envDef.environType
        : tpl.environAffinity === envDef.environType;
    });
    const hegemonyHasLeader =
      attackerRole === "hegemony"
        ? frame.attackerLeaderId !== null
        : frame.defenderLeaderId !== null;
    const insurgentHasLeader =
      attackerRole === "insurgent"
        ? frame.attackerLeaderId !== null
        : frame.defenderLeaderId !== null;
    const hegemonyHasElite = isProvince
      ? (attackerRole === "hegemony" ? attPart.hasElite : defPart.hasElite)
      : false;
    const determinedAssault = isProvince && frame.frozenInputs?.["determinedAssault"] === true;

    let extraShift = determinedAssault ? -2 : 0;
    for (const mod of services.modifiers.forHook("military_combat")) {
      const res = mod.evaluate(
        nextState,
        { environId, attackerRole, defenderRole, isRebellionCombat },
        services.context,
      );
      if (typeof res["columnShift"] === "number") {
        extraShift += res["columnShift"];
      }
    }

    const profile = buildMilitaryCombatProfile({
      attackerRole,
      attackerStrength: attStrengthBig,
      defenderStrength: defStrengthBig,
      attackerLeaderRating: attLeaderBig,
      defenderLeaderRating: defLeaderBig,
      insurgentMatchesEnvironType,
      environActionSection: envDef.actionSection,
      hegemonyHasElite,
      hegemonyHasLeader,
      isRebellionCombat,
      insurgentHasLeader,
      extraShift,
    });

    let attackerLoss: number;
    let defenderLoss: number;
    let primaryDie: number;
    let defenderDie: number | undefined;
    let lossMultiplier = 1;

    if (isProvince) {
      const attackerRoll = rollDieRouted(nextState.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
      const defenderRoll = rollDieRouted(attackerRoll.next, 6, { legacyStream: "dice", v3Domain: "combat" });
      nextState = { ...nextState, rng: defenderRoll.next };
      primaryDie = attackerRoll.value;
      defenderDie = defenderRoll.value;
      const atkCell = lookupMilitaryCrtCell(
        profile.finalColumnIndex,
        attackerRoll.value,
        config.tableOverrides,
        "province_strict",
      );
      const defCell = lookupMilitaryCrtCell(
        profile.finalColumnIndex,
        defenderRoll.value,
        config.tableOverrides,
        "province_strict",
      );
      lossMultiplier = provinceLossMultiplier(
        attStrengthBig + defStrengthBig,
        config.variantFlags.largeBattleCasualtyScaling === true,
        determinedAssault,
      );
      attackerLoss = defCell.attackerLoss * lossMultiplier;
      defenderLoss = atkCell.defenderLoss * lossMultiplier;

      nextState = appendDomainEvent(nextState, {
        kind: "military_combat.rolled",
        actorRole: attackerRole,
        visibility: "public",
        payload: {
          environId,
          attackerRole,
          defenderRole,
          attackerStrength: attStrength,
          defenderStrength: defStrength,
          column: profile.finalColumnKey,
          die: primaryDie,
          attackerDie: primaryDie,
          defenderDie,
          determinedAssault,
          lossMultiplier,
          attackerLoss,
          defenderLoss,
        },
      });
    } else {
      const roll = rollDieRouted(nextState.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
      nextState = { ...nextState, rng: roll.next };
      primaryDie = roll.value;
      const crtCell = lookupMilitaryCrtCell(
        profile.finalColumnIndex,
        roll.value,
        config.tableOverrides,
        "legacy",
      );
      attackerLoss = crtCell.attackerLoss;
      defenderLoss = crtCell.defenderLoss;

      nextState = appendDomainEvent(nextState, {
        kind: "military_combat.rolled",
        actorRole: attackerRole,
        visibility: "public",
        payload: {
          environId,
          attackerRole,
          defenderRole,
          attackerStrength: attStrength,
          defenderStrength: defStrength,
          column: profile.finalColumnKey,
          die: roll.value,
          attackerLoss,
          defenderLoss,
        },
      });
    }

    const attEligibleUnits = isProvince
      ? (attPart.ordinary.length > 0 ? attPart.ordinary : attPart.specialists)
      : attUnits;
    const defEligibleUnits = isProvince
      ? (defPart.ordinary.length > 0 ? defPart.ordinary : defPart.specialists)
      : defUnits;

    const unitStrength = (u: UnitState): number =>
      isProvince
        ? (resolveEffUnitTemplate(campaign, u.templateId, true)?.environCombat ?? 0)
        : getUnitEnvironStrength(u, campaign);

    const attStrengths = attEligibleUnits.map(unitStrength);
    const defStrengths = defEligibleUnits.map(unitStrength);
    const attEligibleTotal = attStrengths.reduce((s, w) => s + Math.max(0, w), 0);
    const defEligibleTotal = defStrengths.reduce((s, w) => s + Math.max(0, w), 0);
    const attMaxFeasible = computeMaxFeasibleLossRemoval(
      attStrengths,
      Math.min(attackerLoss, attEligibleTotal),
    );
    const defMaxFeasible = computeMaxFeasibleLossRemoval(
      defStrengths,
      Math.min(defenderLoss, defEligibleTotal),
    );

    const b2 = requireBoard(nextState);
    const frozenAttachedSovereignsByRole = isProvince
      ? {
          insurgent: getAttachedSovereignIdsInEnviron(b2, environId, "insurgent"),
          hegemony: getAttachedSovereignIdsInEnviron(b2, environId, "hegemony"),
        }
      : undefined;

    const { frameId: lossFrameId, allocators } = allocateFrameId(b2, "loss_combat");
    const lossFrame: LossAllocationFrame = {
      kind: "loss_allocation",
      frameId: lossFrameId,
      context: "military_combat",
      environId,
      eligibleUnitSnapshot: {
        insurgent:
          attackerRole === "insurgent"
            ? attEligibleUnits.map((u) => u.id)
            : defEligibleUnits.map((u) => u.id),
        hegemony:
          attackerRole === "hegemony"
            ? attEligibleUnits.map((u) => u.id)
            : defEligibleUnits.map((u) => u.id),
      },
      lossCeiling: {
        insurgent:
          attackerRole === "insurgent" ? attackerLoss : defenderLoss,
        hegemony:
          attackerRole === "hegemony" ? attackerLoss : defenderLoss,
      },
      maxFeasibleRemoval: {
        insurgent: attackerRole === "insurgent" ? attMaxFeasible : defMaxFeasible,
        hegemony: attackerRole === "hegemony" ? attMaxFeasible : defMaxFeasible,
      },
      simultaneousSelections: {},
      applied: false,
    };

    const parentFrame: MilitaryCombatFrame = {
      ...frame,
      declarationStage: "post_elimination",
      revealGrantIds: grantIds,
      frozenInputs: {
        ...(frame.frozenInputs ?? {}),
        column: profile.finalColumnKey,
        die: primaryDie,
        ...(defenderDie !== undefined ? { attackerDie: primaryDie, defenderDie } : {}),
        ...(isProvince ? {
          hadOrdinaryByRole: {
            insurgent: attackerRole === "insurgent" ? attPart.hasOrdinary : defPart.hasOrdinary,
            hegemony: attackerRole === "hegemony" ? attPart.hasOrdinary : defPart.hasOrdinary,
          },
          frozenAttachedSovereignsByRole,
        } : {}),
      },
      rolledLosses: {
        attacker: attackerLoss,
        defender: defenderLoss,
      },
    };

    return {
      state: { ...nextState, board: { ...b2, allocators } },
      step: { kind: "push", parent: parentFrame, child: lossFrame },
    };
  }

  // Stage 6: Post-elimination Squad Combat interrupt or mutual-elimination skip
  if (frame.declarationStage === "post_elimination") {
    let nextState = state;
    const frozenSovsByRole = frame.frozenInputs?.["frozenAttachedSovereignsByRole"] as
      | Readonly<Record<Role, readonly EntityId[]>>
      | undefined;

    // If returning from Squad OperativeCombatFrame -> move surviving defenders to mission_stack and finish Environ
    if (input.kind === "child_complete" && input.result.kind === "operative_combat") {
      const b2 = requireBoard(nextState);
      const nextOps: Record<OperativeId, OperativeState> = { ...b2.operatives };
      for (const op of getOperativesInEnviron(b2, environId)) {
        if (op.lane === "military_stack") {
          const ownUnits = getOnMapUnitsInEnviron(b2, environId, op.role);
          if (ownUnits.length === 0) {
            nextOps[op.id] = { ...op, lane: "mission_stack" };
          }
        }
      }
      let updatedBoard = { ...b2, operatives: nextOps };
      updatedBoard = applyMissionStackContagion(updatedBoard, environId, "insurgent");
      updatedBoard = applyMissionStackContagion(updatedBoard, environId, "hegemony");
      nextState = { ...nextState, board: updatedBoard };

      if (isProvince && frozenSovsByRole !== undefined) {
        const toDetach: EntityId[] = [];
        for (const r of ["insurgent", "hegemony"] as const) {
          const ownUnits = getOnMapUnitsInEnviron(requireBoard(nextState), environId, r);
          if (ownUnits.length === 0) {
            toDetach.push(...(frozenSovsByRole[r] ?? []));
          }
        }
        nextState = detachSovereignsFromMilitary(nextState, toDetach);
      }

      if (isProvince) {
        const preSquadIds = (frame.frozenInputs?.["preSquadActiveMissionGroupIds"] as readonly EntityId[] | undefined) ?? [];
        const curBoard = requireBoard(nextState);
        const candidates = new Set<EntityId>(preSquadIds);
        for (const g of Object.values(curBoard.missionGroups)) {
          if (!g.isCamp && !g.completed && !g.banked && g.environId === environId) {
            candidates.add(g.id);
          }
        }
        const toAbort: MissionGroupState[] = [];
        const resetGroups: Record<EntityId, MissionGroupState> = { ...curBoard.missionGroups };
        let resetChanged = false;
        for (const gId of candidates) {
          const g = curBoard.missionGroups[gId];
          if (g === undefined || g.isCamp || g.completed || g.banked) continue;
          if (hasSurvivingMissionGroupMember(curBoard, g)) continue;
          const alreadyDispatched =
            (nextState.events ?? []).some(
              (ev) =>
                ev.kind === "mission.aborted" &&
                Array.isArray(ev.payload["abortedGroupIds"]) &&
                (ev.payload["abortedGroupIds"] as readonly unknown[]).includes(g.id),
            );
          if (alreadyDispatched) continue;
          resetGroups[g.id] = { ...g, memberIds: [], aborted: false };
          resetChanged = true;
          toAbort.push(resetGroups[g.id]!);
        }
        if (resetChanged) {
          toAbort.sort(byCreation);
          nextState = {
            ...nextState,
            board: { ...curBoard, missionGroups: resetGroups },
          };
          return processProvinceAbortQueue(
            nextState,
            frame,
            services,
            toAbort.map((g) => g.id),
            "select_environ",
            undefined,
          );
        }
      }

      const nextFrame: MilitaryCombatFrame = {
        ...frame,
        currentEnvironId: null,
        declarationStage: "select_environ",
      };
      return { state: nextState, step: { kind: "continue", frame: nextFrame } };
    }

    // Returning from LossAllocationFrame -> expire end_of_combat reveal grants
    nextState = expireRevealGrants(nextState, campaign, config, {
      kind: "end_of_combat",
      combatId: frame.frameId,
    });

    // Defense-in-depth on Province: ensure co-located specialist_ambush auto-eliminates
    // if all ordinary friendly units were wiped out before squad check.
    if (isProvince) {
      const hadOrdinaryByRole = frame.frozenInputs?.["hadOrdinaryByRole"] as
        | Readonly<Record<Role, boolean>>
        | undefined;
      for (const r of ["insurgent", "hegemony"] as const) {
        if (hadOrdinaryByRole?.[r] === true) {
          const remUnits = getOnMapUnitsInEnviron(requireBoard(nextState), environId, r);
          const remPart = partitionGroundUnits(remUnits, campaign, true);
          if (!remPart.hasOrdinary && remPart.specialists.length > 0) {
            for (const sp of remPart.specialists) {
              const preBoard = requireBoard(nextState);
              const preUnit = preBoard.units[sp.id];
              nextState = eliminateUnitWithReveal(
                nextState,
                campaign,
                sp.id,
                "specialist_ambush_auto_elimination",
              );
              const postBoard = requireBoard(nextState);
              const economy = postBoard.province?.economy as Partial<ProvinceEconomyState> | undefined;
              const rawPool = economy?.poolRemainingByTemplate ?? economy?.unitPoolRemaining;
              if (
                preUnit !== undefined &&
                preUnit.status !== "eliminated" &&
                postBoard.province !== undefined &&
                economy !== undefined &&
                rawPool !== undefined
              ) {
                const normalizedBoard = {
                  ...postBoard,
                  units: { ...postBoard.units, [sp.id]: preUnit },
                  province: {
                    ...postBoard.province,
                    economy: {
                      ...economy,
                      poolRemainingByTemplate: rawPool,
                    },
                  },
                } as ProvinceBoard;
                nextState = pruneDanglingRevealGrants({
                  ...nextState,
                  board: returnToProvincePool(normalizedBoard, sp.id, campaign),
                });
              }
            }
          }
        }
      }
    }

    const b2 = requireBoard(nextState);
    const insUnits = getOnMapUnitsInEnviron(b2, environId, "insurgent");
    const hegUnits = getOnMapUnitsInEnviron(b2, environId, "hegemony");
    const insPart = partitionGroundUnits(insUnits, campaign, isProvince);
    const hegPart = partitionGroundUnits(hegUnits, campaign, isProvince);
    const insStr = Number(insPart.effectiveStrengthBig);
    const hegStr = Number(hegPart.effectiveStrengthBig);

    // Mutual elimination: both sides have 0 surviving strength -> skip Squad combat, move operatives to mission_stack
    if (insStr === 0 && hegStr === 0) {
      const nextOps: Record<OperativeId, OperativeState> = { ...b2.operatives };
      for (const op of getOperativesInEnviron(b2, environId)) {
        if (op.lane === "military_stack") {
          nextOps[op.id] = { ...op, lane: "mission_stack" };
        }
      }
      let updatedBoard = { ...b2, operatives: nextOps };
      updatedBoard = applyMissionStackContagion(updatedBoard, environId, "insurgent");
      updatedBoard = applyMissionStackContagion(updatedBoard, environId, "hegemony");
      nextState = { ...nextState, board: updatedBoard };
      if (isProvince && frozenSovsByRole !== undefined) {
        nextState = detachSovereignsFromMilitary(nextState, [
          ...(frozenSovsByRole.insurgent ?? []),
          ...(frozenSovsByRole.hegemony ?? []),
        ]);
      }
      nextState = appendDomainEvent(nextState, {
        kind: "military_combat.mutual_elimination",
        actorRole: null,
        visibility: "public",
        payload: { environId },
      });

      const nextFrame: MilitaryCombatFrame = {
        ...frame,
        currentEnvironId: null,
        declarationStage: "select_environ",
      };
      return { state: nextState, step: { kind: "continue", frame: nextFrame } };
    }

    // One side totally eliminated while opponent has surviving strength > 0 -> Squad interrupt
    const eliminatedRole: Role | null =
      insStr === 0 && hegStr > 0
        ? "insurgent"
        : hegStr === 0 && insStr > 0
          ? "hegemony"
          : null;

    if (eliminatedRole !== null) {
      const survivingRole = opponentOf(eliminatedRole);
      const survivingPart = survivingRole === "insurgent" ? insPart : hegPart;
      const survivingStr = survivingRole === "insurgent" ? insStr : hegStr;
      const exposedOps = getOperativesInEnviron(b2, environId, eliminatedRole, "military_stack");
      const exposedSovIds: EntityId[] = [];
      if (isProvince && frozenSovsByRole !== undefined) {
        const sovs = getProvinceSovereignsMap(b2);
        for (const sovId of frozenSovsByRole[eliminatedRole] ?? []) {
          const s = sovs?.[sovId];
          if (
            s !== undefined &&
            s.status === "summoned" &&
            s.location?.kind === "environ" &&
            s.location.environId === environId
          ) {
            exposedSovIds.push(sovId);
          }
        }
      }
      const exposedDefenderIds: OperativeId[] = [
        ...exposedOps.map((o) => o.id),
        ...exposedSovIds,
      ];

      if (exposedDefenderIds.length > 0) {
        const survivorOps = getOperativesInEnviron(b2, environId, survivingRole, "military_stack");
        const survivorHasOpLeader = survivorOps.some((op) => {
          const def = isProvince
            ? resolveCharacterDefById(campaign, op.id)
            : findCharacterDef(campaign, op.id);
          return def !== undefined && ((isProvince ? def.groundLeadership : undefined) ?? def.leadership) >= 1;
        });
        const survivorHasSovLeader =
          isProvince &&
          getAttachedSovereignIdsInEnviron(b2, environId, survivingRole).some((sovId) => {
            const sovDef = campaign.sovereigns?.find((s) => s.id === sovId);
            return (sovDef?.groundLeadership ?? 0) >= 1;
          });
        const survivorHasLeader = survivorHasOpLeader || survivorHasSovLeader;

        let squadCombat: number;
        let squadEndurance: number;
        let squadTierKey: string;
        let hasLeaderBonus: boolean;
        let skipSquad = false;

        if (isProvince && config.variantFlags.unitDependentSquadGeneration === true) {
          const candidates: SquadGeneratorCandidate[] = survivingPart.ordinary.map((u, idx) => {
            const eff = resolveEffUnitTemplate(campaign, u.templateId, true)!;
            return {
              unitId: u.id,
              environCombat: eff.environCombat,
              spaceCombat: eff.spaceCombat,
              ...(eff.unitClass !== undefined ? { unitClass: eff.unitClass } : {}),
              status: u.status,
              hasStackedLeader: survivorHasLeader,
              creationOrdinal: u.creationOrdinal ?? idx,
            };
          });
          const eo03 = resolveUnitDependentSquadProfile(
            {
              source: "post_elimination",
              candidates,
              ...(config.tableOverrides !== undefined ? { tableOverrides: config.tableOverrides } : {}),
              hegemonyHasElite: survivingRole === "hegemony" && survivingPart.hasElite,
            },
            resolveVariants(config),
          );
          if (eo03.skipped) {
            skipSquad = true;
            squadCombat = 0;
            squadEndurance = 0;
            squadTierKey = "none";
            hasLeaderBonus = false;
          } else {
            const chosenUnit = survivingPart.ordinary.find((u) => u.id === eo03.selectedUnitId);
            const chosenEff = chosenUnit
              ? resolveEffUnitTemplate(campaign, chosenUnit.templateId, true)
              : undefined;
            squadCombat = eo03.combat;
            squadEndurance = eo03.endurance;
            squadTierKey =
              chosenEff !== undefined
                ? `${chosenEff.environCombat}-${chosenEff.spaceCombat}`
                : "unit_dependent";
            hasLeaderBonus = eo03.hasLeaderBonus;
          }
        } else {
          const squadProfile = lookupSquadProfile(
            survivingStr,
            survivorHasLeader,
            config.tableOverrides,
            isProvince && survivingRole === "hegemony" && survivingPart.hasElite,
          );
          squadCombat = squadProfile.combat;
          squadEndurance = squadProfile.endurance;
          squadTierKey = squadProfile.tierKey;
          hasLeaderBonus = squadProfile.hasLeaderBonus;
        }

        if (!skipSquad) {
          const { frameId: squadFrameId, allocators } = allocateFrameId(b2, "squad_combat");
          const squadFrame: OperativeCombatFrame = {
            kind: "operative_combat",
            frameId: squadFrameId,
            source: "squad",
            environId,
            attackerRole: survivingRole,
            defenderRole: eliminatedRole,
            attackerIds: [`squad_${survivingRole}`],
            defenderIds: exposedDefenderIds,
            activeDefenderIds: exposedDefenderIds,
            inactiveDefenderIds: [],
            round: 1,
            weaponMode: "firefight",
            objective: null,
            posture: null,
            modifiers: {
              squadCombat,
              squadEndurance,
              squadTierKey,
              hasLeaderBonus,
            },
            rolls: null,
            pendingWoundAllocations: {},
            combatCaptiveIds: [],
            returnStage: "engage",
          };
          const preSquadActiveMissionGroupIds = isProvince
            ? Object.values(b2.missionGroups)
                .filter((g) => !g.isCamp && !g.aborted && !g.completed && !g.banked && g.environId === environId)
                .sort(byCreation)
                .map((g) => g.id)
            : undefined;
          const parentWithSnapshot: MilitaryCombatFrame =
            preSquadActiveMissionGroupIds !== undefined
              ? {
                  ...frame,
                  frozenInputs: {
                    ...(frame.frozenInputs ?? {}),
                    preSquadActiveMissionGroupIds,
                  },
                }
              : frame;
          return {
            state: { ...nextState, board: { ...b2, allocators } },
            step: { kind: "push", parent: parentWithSnapshot, child: squadFrame },
          };
        }
      }

      if (isProvince && frozenSovsByRole !== undefined) {
        nextState = detachSovereignsFromMilitary(nextState, frozenSovsByRole[eliminatedRole] ?? []);
      }
    }

    const nextFrame: MilitaryCombatFrame = {
      ...frame,
      currentEnvironId: null,
      declarationStage: "select_environ",
    };
    return { state: nextState, step: { kind: "continue", frame: nextFrame } };
  }

  return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
};
