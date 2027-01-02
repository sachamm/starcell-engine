import type { CreatureDef } from "../../core/campaign.js";
import { compareOrdinal } from "../../core/canonical.js";
import type { DecisionPrompt } from "../../core/decisions.js";
import type { OperativeCombatFrame } from "../../core/frames.js";
import type {
  CombatMode,
  CombatObjective,
  CreatureId,
  EnvironId,
  OperativeId,
  PossessionId,
  Role,
  SpeciesId,
} from "../../core/ids.js";
import { nextIntRouted, rollDieRouted } from "../../core/rng-adapter.js";
import type { GameState } from "../../core/state.js";
import type { FrameHandler, ProfileProviderFn, RuleContext } from "../contracts.js";
import { evaluateCondition } from "../effects/conditions.js";
import {
  allocateId,
  appendDomainEvent,
  clearDanglingPrisonerGuards,
  findCharacterDef,
  findCreatureDef,
  findSpeciesDef,
  findUnitTemplateDef,
  getEffectiveEndurance,
  getEffectiveOperativeStat,
  getOperativesInEnviron,
  getUnitsInEnviron,
  pruneMissionGroupsToActiveMembers,
  requireBoard,
} from "../effects/helpers.js";
import { executeEffects, expireModifiersForPhase } from "../effects/interpreter.js";
import { disposeOperativeEquipment } from "../possessions/disposal.js";
import {
  activatePossessionMode,
  canActivatePossessionMode,
  rollPerCombatBreakdowns,
} from "../possessions/activation.js";
import { operativeCombatPossessionModifier } from "../possessions/modifiers.js";
import {
  applyShieldAndMode,
  clampOpcColumn,
  oppositeRole,
  scaleResidentCombat,
} from "../queries/tables.js";
import {
  differentialToOperativeColumnIndex,
  lookupBreakOffThresholds,
  lookupOperativeCrtCell,
  OPERATIVE_CRT_COLUMNS,
} from "../tables/operative-crt.js";
import { lookupSquadProfile } from "../tables/squad.js";

export interface OperativeCombatProfileResult {
  readonly attackerCombat: number;
  readonly activeDefenderCombat: number;
  readonly diff: number;
  readonly baseColumn: number;
  readonly finalColumn: number;
  readonly finalColumnLabel: string;
  readonly mode: CombatMode;
  readonly objective: CombatObjective;
  readonly attackerShieldReduction: number;
  readonly defenderShieldReduction: number;
  readonly breakActiveThreshold: number;
  readonly breakInactiveThreshold: number;
  readonly orderedShieldMath: string | null;
}

/**
 * Computes effective creature combat & endurance accounting for growth, wounds,
 * and group stat reduction (declarative CreatureDef).
 */
export function computeCreatureEffectiveStats(
  creature: CreatureDef,
  round: number,
  woundsTaken: number,
  activeDefenderIds: readonly OperativeId[],
  state: GameState,
  context: RuleContext,
): { readonly combat: number; readonly endurance: number } {
  const board = requireBoard(state);
  let combat = creature.combat;
  let endurance = creature.endurance;

  if (creature.growth !== undefined && round >= creature.growth.fromRound) {
    const steps =
      Math.floor((round - creature.growth.fromRound) / Math.max(1, creature.growth.everyRounds)) + 1;
    combat += steps * creature.growth.strength;
    endurance += steps * creature.growth.endurance;
  }

  if (creature.woundsReduceStrength === true) {
    const ignored = creature.woundsIgnoredForStrength ?? 0;
    const effectiveWounds = Math.max(0, woundsTaken - ignored);
    const delta = creature.strengthDeltaPerWound ?? -1;
    combat = Math.max(0, combat + effectiveWounds * delta);
  }

  if (creature.strengthReducedByGroupStat !== undefined) {
    let maxStat = 0;
    for (const id of activeDefenderIds) {
      const op = board.operatives[id];
      const charDef = findCharacterDef(context.campaign, id);
      if (op !== undefined && charDef !== undefined) {
        const val = getEffectiveOperativeStat(op, charDef, creature.strengthReducedByGroupStat);
        if (val > maxStat) maxStat = val;
      }
    }
    combat = Math.max(0, combat - maxStat);
  }

  return { combat, endurance };
}

/**
 * Shared pure Operative Combat Round profile (SS-TBL-OPC, SS-TBL-SQD, RUL-02, RUL-06, RUL-17).
 */
export function buildOperativeCombatProfile(
  state: GameState,
  params: Readonly<Record<string, unknown>>,
  context: RuleContext,
): OperativeCombatProfileResult {
  const board = requireBoard(state);
  const source = (params["source"] as OperativeCombatFrame["source"] | undefined) ?? "operatives";
  const environId = params["environId"] as EnvironId;
  const attackerRole = (params["attackerRole"] as Role | null | undefined) ?? null;
  const attackerIds = (params["attackerIds"] as readonly string[] | undefined) ?? [];
  const activeDefenderIds = (params["activeDefenderIds"] as readonly OperativeId[] | undefined) ?? [];
  const mode = (params["mode"] as CombatMode | undefined) ?? (source === "squad" ? "firefight" : "hand_to_hand");
  const objective = (params["objective"] as CombatObjective | undefined) ?? "kill";
  const round = (params["round"] as number | undefined) ?? 1;
  const failedActiveBreakOff = params["failedActiveBreakOff"] === true;
  const attackerDeclaredItems = (params["attackerDeclaredItemIds"] as readonly PossessionId[] | undefined) ?? [];
  const defenderDeclaredItems = (params["defenderDeclaredItemIds"] as readonly PossessionId[] | undefined) ?? [];
  const creatureId = params["creatureId"] as CreatureId | undefined;
  const creatureWounds = (params["creatureWounds"] as number | undefined) ?? 0;
  const speciesId = params["speciesId"] as SpeciesId | undefined;

  const attMods = operativeCombatPossessionModifier.evaluate(
    state,
    { combatSide: "attacker", combatMode: mode, declaredItemIds: attackerDeclaredItems },
    context,
  );
  const defMods = operativeCombatPossessionModifier.evaluate(
    state,
    { combatSide: "defender", combatMode: mode, declaredItemIds: defenderDeclaredItems },
    context,
  );

  // 1. Attacker combat value
  let attackerCombat = 0;
  let fixedColumn: number | undefined;
  let surpriseShift = 0;
  let attackStat: "combat" | "intelligence" = "combat";

  if (source === "operatives") {
    for (const id of attackerIds) {
      const op = board.operatives[id];
      const charDef = findCharacterDef(context.campaign, id);
      if (op !== undefined && charDef !== undefined && !op.disabledThisPhase) {
        attackerCombat += getEffectiveOperativeStat(op, charDef, "combat", {
          combatSide: "attacker",
          combatMode: mode,
        });
      }
    }
    attackerCombat += Number(attMods["combatBonus"] ?? 0);
  } else if (source === "squad" && attackerRole !== null) {
    const units = getUnitsInEnviron(board, environId, attackerRole);
    let milStr = 0;
    for (const u of units) {
      const tmpl = findUnitTemplateDef(context.campaign, u.templateId);
      milStr += tmpl?.environCombat ?? 0;
    }
    const hasLeader = getOperativesInEnviron(board, environId, attackerRole, "military_stack").some((o) => {
      const c = findCharacterDef(context.campaign, o.id);
      return c !== undefined && getEffectiveOperativeStat(o, c, "leadership") >= 1;
    });
    attackerCombat = lookupSquadProfile(
      Math.max(1, milStr),
      hasLeader,
      context.ruleset.config.tableOverrides,
    ).combat;
  } else if ((source === "creature" || source === "security_drones") && creatureId !== undefined) {
    const creature = findCreatureDef(context.campaign, creatureId);
    if (creature !== undefined) {
      const stats = computeCreatureEffectiveStats(
        creature,
        round,
        creatureWounds,
        activeDefenderIds,
        state,
        context,
      );
      attackerCombat = stats.combat;
      fixedColumn = creature.fixedColumn;
      attackStat = creature.attackStat;
      if (round === 1 && creature.surpriseShift !== undefined && defMods["negateCreatureSurprise"] !== true) {
        surpriseShift = creature.surpriseShift;
      }
    }
  } else if (source === "hostile_residents" && speciesId !== undefined) {
    const species = findSpeciesDef(context.campaign, speciesId);
    if (species !== undefined) {
      attackerCombat = species.combat;
      const num = defMods["residentsScaleNumerator"] as number | null;
      const den = defMods["residentsScaleDenominator"] as number | null;
      if (num != null && den != null) {
        const rounding = defMods["residentsScaleRounding"] === "up" ? "up" : "down";
        attackerCombat = scaleResidentCombat(attackerCombat, num, den, rounding);
      }
    }
  }

  // 2. Active Defender combat (or intelligence for mental creatures)
  let activeDefenderCombat = 0;
  for (const id of activeDefenderIds) {
    const op = board.operatives[id];
    const charDef = findCharacterDef(context.campaign, id);
    if (op !== undefined && charDef !== undefined && !op.disabledThisPhase) {
      activeDefenderCombat += getEffectiveOperativeStat(op, charDef, attackStat, {
        combatSide: "defender",
        combatMode: mode,
      });
    }
  }
  if (attackStat === "combat") {
    activeDefenderCombat += Number(defMods["combatBonus"] ?? 0);
  }

  // 3. Column & Shifts
  const diff = attackerCombat - activeDefenderCombat;
  const baseColumn =
    fixedColumn !== undefined
      ? clampOpcColumn(fixedColumn)
      : differentialToOperativeColumnIndex(diff);
  let shift = 0;
  if (objective === "capture") {
    shift -= 2;
  }
  shift += surpriseShift;
  if (failedActiveBreakOff) {
    // RUL-06: Failed active break-off shifts +1 col on THIS immediate round
    shift += 1;
  }
  const finalColumn = clampOpcColumn(baseColumn + shift);
  const attackerShieldReduction = Number(attMods["woundReductionBeforeFirefight"] ?? 0);
  const defenderShieldReduction = Number(defMods["woundReductionBeforeFirefight"] ?? 0);

  const sampleShield =
    defenderShieldReduction > 0
      ? applyShieldAndMode(3, defenderShieldReduction, mode).explanation
      : attackerShieldReduction > 0
        ? applyShieldAndMode(3, attackerShieldReduction, mode).explanation
        : null;

  const breakThresholds = lookupBreakOffThresholds(
    finalColumn,
    context.ruleset.config.tableOverrides,
  );

  return {
    attackerCombat,
    activeDefenderCombat,
    diff,
    baseColumn,
    finalColumn,
    finalColumnLabel: OPERATIVE_CRT_COLUMNS[finalColumn] ?? "0",
    mode,
    objective,
    attackerShieldReduction,
    defenderShieldReduction,
    breakActiveThreshold: breakThresholds.active,
    breakInactiveThreshold: breakThresholds.inactive,
    orderedShieldMath: sampleShield,
  };
}

export const operativeCombatProfileProvider: ProfileProviderFn = (state, params, context) => {
  return buildOperativeCombatProfile(state, params, context) as unknown as Readonly<Record<string, unknown>>;
};

function findCaptorGuardId(
  state: GameState,
  environId: EnvironId,
  captorRole: Role,
  preferredIds?: readonly string[],
): string | null {
  const board = requireBoard(state);
  if (preferredIds !== undefined) {
    for (const id of preferredIds) {
      const op = board.operatives[id];
      if (
        op !== undefined &&
        op.role === captorRole &&
        op.environId === environId &&
        (op.lane === "mission_stack" || op.lane === "military_stack")
      ) {
        return op.id;
      }
      const u = board.units[id];
      if (u !== undefined && u.role === captorRole && u.status === "on_map" && u.environId === environId) {
        return u.id;
      }
    }
  }
  const opGuard = getOperativesInEnviron(board, environId, captorRole).find(
    (o) => o.lane === "mission_stack" || o.lane === "military_stack",
  );
  if (opGuard !== undefined) return opGuard.id;
  const unitGuard = getUnitsInEnviron(board, environId, captorRole)[0];
  return unitGuard?.id ?? null;
}

function negateCombatCaptures(
  state: GameState,
  captiveIds: readonly OperativeId[],
  environId: EnvironId,
  confiscatedByCaptive?: Readonly<Record<string, readonly PossessionId[]>>,
): GameState {
  if (captiveIds.length === 0) return state;
  const board = requireBoard(state);
  const nextOps = { ...board.operatives };
  const nextPoss = { ...board.possessions };
  for (const id of captiveIds) {
    const op = nextOps[id];
    if (op !== undefined && op.lane === "prisoner") {
      nextOps[id] = {
        ...op,
        lane: "mission_stack",
        environId,
        guardedById: null,
      };
      // R2-P3: Return gear confiscated during this same combat when captures are negated
      const gearIds = confiscatedByCaptive?.[id] ?? [];
      for (const posId of gearIds) {
        const pos = nextPoss[posId];
        if (pos !== undefined && pos.zone === "confiscated") {
          nextPoss[posId] = {
            ...pos,
            zone: "owned",
            ownerOperativeId: id,
            confiscatedByRole: null,
            declaredInContext: null,
          };
        }
      }
    }
  }
  return {
    ...state,
    board: {
      ...board,
      operatives: nextOps,
      possessions: nextPoss,
    },
  };
}

function applyWoundsToOperatives(
  state: GameState,
  targetIds: readonly OperativeId[],
  totalWounds: number,
  allocations: Readonly<Record<string, number>> | undefined,
  context: RuleContext,
): { readonly state: GameState; readonly killedIds: readonly OperativeId[] } {
  if (totalWounds <= 0 || targetIds.length === 0) {
    return { state, killedIds: [] };
  }
  let nextState = state;
  const killedIds: OperativeId[] = [];
  let remaining = totalWounds;

  // Apply explicit allocations first if provided, otherwise distribute deterministically
  const sortedTargets = [...targetIds].sort(compareOrdinal);
  const woundMap = new Map<OperativeId, number>();
  if (allocations !== undefined) {
    for (const id of sortedTargets) {
      const w = allocations[id];
      if (typeof w === "number" && w > 0 && remaining > 0) {
        const applied = Math.min(w, remaining);
        woundMap.set(id, applied);
        remaining -= applied;
      }
    }
  }
  let idx = 0;
  while (remaining > 0 && sortedTargets.length > 0) {
    const id = sortedTargets[idx % sortedTargets.length]!;
    woundMap.set(id, (woundMap.get(id) ?? 0) + 1);
    remaining -= 1;
    idx += 1;
  }

  for (const [id, added] of woundMap.entries()) {
    const curBoard = requireBoard(nextState);
    const op = curBoard.operatives[id];
    const charDef = findCharacterDef(context.campaign, id);
    if (op === undefined || op.lane === "eliminated") continue;
    const nextWounds = op.wounds + added;
    const endurance = charDef !== undefined ? getEffectiveEndurance(op, charDef) : 99;
    if (nextWounds >= endurance) {
      const disposed = disposeOperativeEquipment(nextState, id, "killed", context);
      nextState = disposed.state;
      const b2 = requireBoard(nextState);
      nextState = clearDanglingPrisonerGuards({
        ...nextState,
        board: {
          ...b2,
          operatives: {
            ...b2.operatives,
            [id]: {
              ...b2.operatives[id]!,
              wounds: nextWounds,
              lane: "eliminated",
              environId: null,
              detected: false,
              transportId: null,
              guardedById: null,
            },
          },
        },
      });
      killedIds.push(id);
    } else {
      nextState = {
        ...nextState,
        board: {
          ...curBoard,
          operatives: {
            ...curBoard.operatives,
            [id]: { ...op, wounds: nextWounds },
          },
        },
      };
    }
  }

  return { state: nextState, killedIds };
}

/**
 * Resumable `OperativeCombatFrame` handler (SS-TBL-OPC, SS-TBL-SQD, ERR-03, ERR-17, RUL-02, RUL-06, RUL-16, RUL-17).
 */
export const handleOperativeCombatFrame: FrameHandler<"operative_combat"> = (
  state,
  frame,
  services,
  input,
) => {
  const board = requireBoard(state);
  const { context } = services;
  const creatureId = frame.modifiers["creatureId"] as CreatureId | undefined;
  const creatureDef = creatureId !== undefined ? findCreatureDef(context.campaign, creatureId) : undefined;
  const speciesId = frame.modifiers["speciesId"] as SpeciesId | undefined;
  const speciesDef = speciesId !== undefined ? findSpeciesDef(context.campaign, speciesId) : undefined;
  const creatureWounds = Number(frame.modifiers["creatureWounds"] ?? 0);
  const declaredDefenderItems =
    (frame.modifiers["declaredDefenderItemIds"] as readonly PossessionId[] | undefined) ?? [];
  const declaredAttackerItems =
    (frame.modifiers["declaredAttackerItemIds"] as readonly PossessionId[] | undefined) ?? [];

  // Helper to finish combat cleanly (rolls per_combat breakdowns per RUL-16 & expires combat modifiers per R2-P2-1)
  const finishCombat = (
    curState: GameState,
    payload: Readonly<Record<string, unknown>>,
  ): { readonly state: GameState; readonly step: ReturnType<FrameHandler<"operative_combat">>["step"] } => {
    const bd = rollPerCombatBreakdowns(
      curState,
      [...declaredAttackerItems, ...declaredDefenderItems],
      context,
    );
    const exp = expireModifiersForPhase(bd.state, ["combat_round", "combat"], {
      ruleContext: context,
      actorRole: frame.defenderRole,
      environId: frame.environId,
    });
    const prunedState = pruneMissionGroupsToActiveMembers(exp.state);
    return {
      state: prunedState,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "operative_combat",
          status: "completed",
          payload,
        },
      },
    };
  };

  // Stage 1: Engage (mode & objective lock, creature attackWhen/non_combat/onEncounter)
  if (frame.returnStage === "engage") {
    // R2-P1-6: Public-predicate item.respond trigger family #1: Insurgent-attacked combat round > 1
    const roundRespondKey = `itemRespondDoneRound_${frame.round}`;
    if (
      frame.round > 1 &&
      frame.defenderRole === "insurgent" &&
      frame.modifiers[roundRespondKey] !== true
    ) {
      const triggerKey = "combat:round_gt_1";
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
        if (payload["pass"] !== true) {
          const posId = payload["possessionId"] as PossessionId | undefined;
          if (posId === undefined) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const posDef = context.campaign.possessions.possessions.find((p) => p.id === posId);
          const requestedModeId = payload["modeId"] as string | undefined;
          const modeDef =
            requestedModeId !== undefined
              ? posDef?.modes.find((m) => m.id === requestedModeId)
              : posDef?.modes.find(
                  (m) => m.trigger === "on_activated_use" || m.trigger === "on_character_combat",
                );
          if (modeDef === undefined) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const targetOpId = payload["targetOperativeId"] as OperativeId | undefined;
          const currentPhase: "movement" | "search" | "mission" =
            state.phase === "mission"
              ? "mission"
              : state.phase === "movement" || state.phase === "military_combat"
                ? "movement"
                : "search";
          const checkCtx = {
            trigger: modeDef.trigger,
            activeTurnRole: state.activeTurnRole ?? frame.defenderRole,
            currentPhase,
            evalContext: {
              ruleContext: context,
              actorRole: input.role,
              environId: frame.environId,
            },
          };
          const elig = canActivatePossessionMode(nextState, posId, modeDef.id, checkCtx);
          if (!elig.ok) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const act = activatePossessionMode(nextState, posId, modeDef.id, checkCtx, {
            contextTag: `${frame.frameId}_r${frame.round}`,
            ...(targetOpId !== undefined ? { choices: { chosenTargetOperativeId: targetOpId } } : {}),
          });
          nextState = act.state;
        }
        return {
          state: nextState,
          step: {
            kind: "continue",
            frame: {
              ...frame,
              modifiers: { ...frame.modifiers, [roundRespondKey]: true },
            },
          },
        };
      }

      const optedOut = (board.itemRespondOptOutsByRole["insurgent"] ?? []).includes(triggerKey);
      if (!optedOut) {
        const promptAlloc = allocateId(state, "prompt", "prm_item_respond_combat");
        const prompt: DecisionPrompt = {
          promptId: promptAlloc.id,
          role: "insurgent",
          kind: "item.respond",
          context: {
            frameId: frame.frameId,
            environId: frame.environId,
            round: frame.round,
            trigger: "on_activated_use",
            triggerKey,
          },
        };
        return {
          state: promptAlloc.state,
          step: { kind: "await", frame, decision: { mode: "single", prompt } },
        };
      }
    }

    if (input.kind === "enter") {
      // Handle Creature declarative preconditions & non-combat encounters
      if ((frame.source === "creature" || frame.source === "security_drones") && creatureDef !== undefined) {
        let nextState = state;
        if (creatureDef.oncePerGame === true) {
          if (board.oncePerGameCreaturesUsed.includes(creatureDef.id)) {
            return finishCombat(state, { skipped: "once_per_game_already_used" });
          }
          nextState = {
            ...nextState,
            board: {
              ...board,
              oncePerGameCreaturesUsed: [...board.oncePerGameCreaturesUsed, creatureDef.id],
            },
          };
        }
        if (
          creatureDef.attackWhen !== undefined &&
          !evaluateCondition(creatureDef.attackWhen, nextState, {
            ruleContext: context,
            actorRole: frame.defenderRole,
            environId: frame.environId,
          })
        ) {
          return finishCombat(nextState, { skipped: "attack_when_false" });
        }
        if (creatureDef.onEncounter !== undefined && creatureDef.onEncounter.length > 0) {
          const enc = executeEffects(creatureDef.onEncounter, nextState, {
            ruleContext: context,
            actorRole: frame.defenderRole,
            environId: frame.environId,
            ...(frame.defenderIds[0] !== undefined ? { actorOperativeId: frame.defenderIds[0] } : {}),
          });
          nextState = enc.state;
        }
        if (creatureDef.combatMode === "non_combat") {
          return finishCombat(nextState, { nonCombatResolved: true, creatureId: creatureDef.id });
        }
        // Check mental creature immunity
        const defMods = operativeCombatPossessionModifier.evaluate(
          nextState,
          { combatSide: "defender", combatMode: creatureDef.combatMode, declaredItemIds: declaredDefenderItems },
          context,
        );
        if (creatureDef.attackStat === "intelligence" && defMods["immuneToMentalCreatures"] === true) {
          return finishCombat(nextState, { skipped: "immune_to_mental_creatures" });
        }

        const lockedFrame: OperativeCombatFrame = {
          ...frame,
          weaponMode: creatureDef.combatMode,
          objective: "kill",
          returnStage: "posture",
        };
        return { state: nextState, step: { kind: "continue", frame: lockedFrame } };
      }

      if (frame.source === "hostile_residents" && speciesDef !== undefined) {
        const lockedFrame: OperativeCombatFrame = {
          ...frame,
          weaponMode: speciesDef.combatMode,
          objective: "kill",
          returnStage: "posture",
        };
        return { state, step: { kind: "continue", frame: lockedFrame } };
      }

      // Operative or Squad attack: prompt attacker for `opcombat.engage`
      const attackerRole = frame.attackerRole ?? oppositeRole(frame.defenderRole);
      const promptAlloc = allocateId(state, "prompt", "prm_opcombat_engage");
      const prompt: DecisionPrompt = {
        promptId: promptAlloc.id,
        role: attackerRole,
        kind: "opcombat.engage",
        context: {
          frameId: frame.frameId,
          environId: frame.environId,
          source: frame.source,
          round: frame.round,
          passAllowed: frame.posture?.["passAllowed"] === true,
          allowedModes: frame.source === "squad" ? ["firefight"] : ["hand_to_hand", "firefight"],
          defenderIds: frame.defenderIds,
          attackerIds: frame.attackerIds,
        },
      };
      return {
        state: promptAlloc.state,
        step: { kind: "await", frame, decision: { mode: "single", prompt } },
      };
    }

    if (input.kind === "action" && input.action.kind === "opcombat.engage") {
      const payload = input.action.payload;
      if (payload["pass"] === true && frame.posture?.["passAllowed"] === true) {
        return finishCombat(state, { declined: true });
      }
      const mode: CombatMode =
        frame.source === "squad"
          ? "firefight"
          : ((payload["mode"] as CombatMode | undefined) ?? "hand_to_hand");
      const objective: CombatObjective =
        (payload["objective"] as CombatObjective | undefined) ?? "kill";
      const rawAttDeclared = (payload["declaredItemIds"] as readonly PossessionId[] | undefined) ?? [];
      const attModes =
        (payload["declaredItemModes"] as Readonly<Record<string, string>> | undefined) ?? {};
      const existingModes =
        (frame.modifiers["declaredItemModes"] as Readonly<Record<string, string>> | undefined) ?? {};
      // RC2-P2-6: Reject duplicate item IDs and verify owner is a participating attacker operative
      const seenAttItems = new Set<PossessionId>();
      const attSet = new Set<string>(frame.attackerIds);
      const attDeclared: PossessionId[] = [];
      for (const pid of rawAttDeclared) {
        if (seenAttItems.has(pid)) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        seenAttItems.add(pid);
        const pos = board.possessions[pid];
        if (
          pos === undefined ||
          pos.zone !== "owned" ||
          pos.ownerOperativeId === null ||
          (frame.source === "operatives" && !attSet.has(pos.ownerOperativeId))
        ) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        attDeclared.push(pid);
      }

      const lockedFrame: OperativeCombatFrame = {
        ...frame,
        weaponMode: mode,
        objective,
        modifiers: {
          ...frame.modifiers,
          declaredAttackerItemIds: [...new Set([...declaredAttackerItems, ...attDeclared])],
          declaredItemModes: { ...existingModes, ...attModes },
        },
        returnStage: "posture",
      };
      return { state, step: { kind: "continue", frame: lockedFrame } };
    }
  }

  // Stage 2: Posture (active/inactive lanes, 3-way break-off, ERR-17 sole disabled check)
  if (frame.returnStage === "posture") {
    const livingDefenders = frame.defenderIds.filter((id) => {
      const op = board.operatives[id];
      return op !== undefined && op.lane !== "eliminated" && op.lane !== "prisoner";
    });
    if (livingDefenders.length === 0) {
      return finishCombat(state, { defendersEliminated: true });
    }

    // ERR-17: If sole surviving defender is disabled, resolve via `opcombat.resolveDisabled`
    if (livingDefenders.length === 1 && board.operatives[livingDefenders[0]!]?.disabledThisPhase) {
      const victorRole = frame.attackerRole ?? oppositeRole(frame.defenderRole);
      const promptAlloc = allocateId(state, "prompt", "prm_opcombat_disabled");
      const prompt: DecisionPrompt = {
        promptId: promptAlloc.id,
        role: victorRole,
        kind: "opcombat.resolveDisabled",
        context: {
          frameId: frame.frameId,
          environId: frame.environId,
          targetOperativeIds: [livingDefenders[0]!],
          disabledOperativeIds: [livingDefenders[0]!],
          round: frame.round,
        },
      };
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame: {
            ...frame,
            modifiers: {
              ...frame.modifiers,
              disabledResolveTargetId: livingDefenders[0]!,
              disabledResolveVictorRole: victorRole,
            },
            returnStage: "resolve_disabled",
          },
          decision: { mode: "single", prompt },
        },
      };
    }

    // RC2-P3 ERR-17: Also cover sole surviving disabled attacker in operative-vs-operative combat
    if (frame.source === "operatives") {
      const livingAttackers = frame.attackerIds.filter((id) => {
        const op = board.operatives[id];
        return op !== undefined && op.lane !== "eliminated" && op.lane !== "prisoner";
      });
      if (livingAttackers.length === 1 && board.operatives[livingAttackers[0]!]?.disabledThisPhase) {
        const victorRole = frame.defenderRole;
        const promptAlloc = allocateId(state, "prompt", "prm_opcombat_disabled");
        const prompt: DecisionPrompt = {
          promptId: promptAlloc.id,
          role: victorRole,
          kind: "opcombat.resolveDisabled",
          context: {
            frameId: frame.frameId,
            environId: frame.environId,
            targetOperativeIds: [livingAttackers[0]!],
            disabledOperativeIds: [livingAttackers[0]!],
            round: frame.round,
          },
        };
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...frame,
              modifiers: {
                ...frame.modifiers,
                disabledResolveTargetId: livingAttackers[0]!,
                disabledResolveVictorRole: victorRole,
              },
              returnStage: "resolve_disabled",
            },
            decision: { mode: "single", prompt },
          },
        };
      }
    }

    // R2-P1-6: Public-predicate item.respond trigger family #1: Insurgent-attacked combat round > 1
    const roundRespondKey = `itemRespondDoneRound_${frame.round}`;
    if (
      frame.round > 1 &&
      frame.defenderRole === "insurgent" &&
      frame.modifiers[roundRespondKey] !== true
    ) {
      const triggerKey = "combat:round_gt_1";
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
        if (payload["pass"] !== true) {
          const posId = payload["possessionId"] as PossessionId | undefined;
          if (posId === undefined) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const posDef = context.campaign.possessions.possessions.find((p) => p.id === posId);
          const requestedModeId = payload["modeId"] as string | undefined;
          const modeDef =
            requestedModeId !== undefined
              ? posDef?.modes.find((m) => m.id === requestedModeId)
              : posDef?.modes.find(
                  (m) => m.trigger === "on_activated_use" || m.trigger === "on_character_combat",
                );
          if (modeDef === undefined) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const targetOpId = payload["targetOperativeId"] as OperativeId | undefined;
          const currentPhase: "movement" | "search" | "mission" =
            state.phase === "mission"
              ? "mission"
              : state.phase === "movement" || state.phase === "military_combat"
                ? "movement"
                : "search";
          const checkCtx = {
            trigger: modeDef.trigger,
            activeTurnRole: state.activeTurnRole ?? frame.defenderRole,
            currentPhase,
            evalContext: {
              ruleContext: context,
              actorRole: input.role,
              environId: frame.environId,
            },
          };
          const elig = canActivatePossessionMode(nextState, posId, modeDef.id, checkCtx);
          if (!elig.ok) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const act = activatePossessionMode(nextState, posId, modeDef.id, checkCtx, {
            contextTag: `${frame.frameId}_r${frame.round}`,
            ...(targetOpId !== undefined ? { choices: { chosenTargetOperativeId: targetOpId } } : {}),
          });
          nextState = act.state;
        }
        return {
          state: nextState,
          step: {
            kind: "continue",
            frame: {
              ...frame,
              modifiers: { ...frame.modifiers, [roundRespondKey]: true },
            },
          },
        };
      }

      const optedOut = (board.itemRespondOptOutsByRole["insurgent"] ?? []).includes(triggerKey);
      if (!optedOut) {
        const promptAlloc = allocateId(state, "prompt", "prm_item_respond_combat");
        const prompt: DecisionPrompt = {
          promptId: promptAlloc.id,
          role: "insurgent",
          kind: "item.respond",
          context: {
            frameId: frame.frameId,
            environId: frame.environId,
            round: frame.round,
            trigger: "on_activated_use",
            triggerKey,
          },
        };
        return {
          state: promptAlloc.state,
          step: { kind: "await", frame, decision: { mode: "single", prompt } },
        };
      }
    }

    if (input.kind === "enter") {
      const promptAlloc = allocateId(state, "prompt", "prm_opcombat_posture");
      const prompt: DecisionPrompt = {
        promptId: promptAlloc.id,
        role: frame.defenderRole,
        kind: "opcombat.posture",
        context: {
          frameId: frame.frameId,
          environId: frame.environId,
          round: frame.round,
          source: frame.source,
          mode: frame.weaponMode,
          objective: frame.objective,
          defenderIds: livingDefenders,
          breakOffPolicy: creatureDef?.breakOff ?? "normal",
          ...(creatureId !== undefined ? { creatureId, creatureWounds } : {}),
        },
      };
      return {
        state: promptAlloc.state,
        step: { kind: "await", frame, decision: { mode: "single", prompt } },
      };
    }

    if (input.kind === "action" && input.action.kind === "opcombat.posture") {
      const payload = input.action.payload;
      const requestedActive = (payload["activeDefenderIds"] as readonly OperativeId[] | undefined) ?? livingDefenders;
      const breakOffAttempt = (payload["breakOff"] as "none" | "inactive_only" | "all" | undefined) ?? "none";
      const rawDefDeclared = (payload["declaredItemIds"] as readonly PossessionId[] | undefined) ?? [];
      const defModes =
        (payload["declaredItemModes"] as Readonly<Record<string, string>> | undefined) ?? {};
      const existingModes =
        (frame.modifiers["declaredItemModes"] as Readonly<Record<string, string>> | undefined) ?? {};

      // RC2-P2-6: Reject duplicate item IDs and verify owner is a living defender
      const seenDefItems = new Set<PossessionId>();
      const livingDefSet = new Set<string>(livingDefenders);
      const defDeclared: PossessionId[] = [];
      for (const pid of rawDefDeclared) {
        if (seenDefItems.has(pid)) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        seenDefItems.add(pid);
        const pos = board.possessions[pid];
        if (
          pos === undefined ||
          pos.zone !== "owned" ||
          pos.ownerOperativeId === null ||
          !livingDefSet.has(pos.ownerOperativeId)
        ) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        defDeclared.push(pid);
      }

      // Enforce disabled operatives are forced inactive; RUL-02 allows any 1 surviving defender Active even at Combat 0
      const activeSet = new Set(
        requestedActive.filter((id) => livingDefenders.includes(id) && !board.operatives[id]?.disabledThisPhase),
      );
      if (activeSet.size === 0) {
        const firstNonDisabled = livingDefenders.find((id) => !board.operatives[id]?.disabledThisPhase);
        if (firstNonDisabled !== undefined) activeSet.add(firstNonDisabled);
      }
      const activeIds = [...activeSet].sort(compareOrdinal);
      const inactiveIds = livingDefenders.filter((id) => !activeSet.has(id)).sort(compareOrdinal);

      const nextFrame: OperativeCombatFrame = {
        ...frame,
        activeDefenderIds: activeIds,
        inactiveDefenderIds: inactiveIds,
        posture: { ...frame.posture, breakOffAttempt },
        modifiers: {
          ...frame.modifiers,
          declaredDefenderItemIds: [...new Set([...declaredDefenderItems, ...defDeclared])],
          declaredItemModes: { ...existingModes, ...defModes },
        },
        returnStage: "resolve_round",
      };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }
  }

  // Stage 2b: ERR-17 Resolve disabled sole combatant (defender OR attacker)
  if (frame.returnStage === "resolve_disabled" && input.kind === "action" && input.action.kind === "opcombat.resolveDisabled") {
    const explicitTarget = frame.modifiers["disabledResolveTargetId"] as OperativeId | undefined;
    const targetId =
      explicitTarget ??
      frame.defenderIds.find((id) => board.operatives[id]?.disabledThisPhase) ??
      frame.attackerIds.find((id) => board.operatives[id]?.disabledThisPhase);
    const victorRole =
      (frame.modifiers["disabledResolveVictorRole"] as Role | undefined) ??
      frame.attackerRole ??
      oppositeRole(frame.defenderRole);
    const choice = (input.action.payload["choice"] as "capture" | "kill" | undefined) ?? "capture";
    let nextState = state;
    if (targetId !== undefined) {
      if (choice === "kill") {
        const disposed = disposeOperativeEquipment(nextState, targetId, "killed", context);
        nextState = disposed.state;
        const b2 = requireBoard(nextState);
        nextState = clearDanglingPrisonerGuards({
          ...nextState,
          board: {
            ...b2,
            operatives: {
              ...b2.operatives,
              [targetId]: {
                ...b2.operatives[targetId]!,
                lane: "eliminated",
                environId: null,
                detected: false,
                transportId: null,
                guardedById: null,
              },
            },
          },
        });
      } else {
        const captor = victorRole;
        const disposed = disposeOperativeEquipment(nextState, targetId, "captured", context, { captorRole: captor });
        nextState = disposed.state;
        const preferredGuards = captor === frame.defenderRole ? frame.defenderIds : frame.attackerIds;
        const guardId = findCaptorGuardId(nextState, frame.environId, captor, preferredGuards);
        const b2 = requireBoard(nextState);
        nextState = clearDanglingPrisonerGuards({
          ...nextState,
          board: {
            ...b2,
            operatives: {
              ...b2.operatives,
              [targetId]: {
                ...b2.operatives[targetId]!,
                lane: "prisoner",
                detected: false,
                guardedById: guardId,
              },
            },
          },
        });
      }
    }
    return finishCombat(nextState, { resolvedDisabled: choice, targetId });
  }

  // Stage 3: Resolve Combat Round
  if (frame.returnStage === "resolve_round") {
    let nextState = state;
    const mode = frame.weaponMode ?? "hand_to_hand";
    const objective = frame.objective ?? "kill";
    const breakOffAttempt = (frame.posture?.["breakOffAttempt"] as "none" | "inactive_only" | "all" | undefined) ?? "none";

    // Activate any newly declared single-use/per_use combat items (R2-P3: support non-first modes like bodyguard_bot absorb_wounds)
    let defenderAbsorbedWounds = 0;
    let attackerAbsorbedWounds = 0;
    const declaredModeByItem =
      (frame.modifiers["declaredItemModes"] as Readonly<Record<string, string>> | undefined) ?? {};
    for (const posId of [...declaredAttackerItems, ...declaredDefenderItems]) {
      const pos = requireBoard(nextState).possessions[posId];
      if (pos === undefined || pos.zone !== "owned" || pos.ownerOperativeId === null) continue;
      if (pos.declaredInContext === frame.frameId) continue;
      const def = context.campaign.possessions.possessions.find((p) => p.id === posId);
      if (def === undefined) continue;
      const requestedModeId = declaredModeByItem[posId];
      // RC2-P2-2: Never auto-fire BOTH modes or sacrifice a single_use mode (e.g. bodyguard_bot absorb_wounds)
      // unless explicitly chosen via `declaredItemModes[posId]`.
      const candidateModes =
        requestedModeId !== undefined
          ? def.modes.filter((m) => m.id === requestedModeId)
          : def.modes.filter((m) => m.trigger === "on_character_combat");
      const nonSacrificeModes = candidateModes.filter((m) => m.durability.kind !== "single_use");
      const modesToTry =
        requestedModeId !== undefined
          ? candidateModes
          : nonSacrificeModes.length > 0
            ? [nonSacrificeModes[0]!]
            : candidateModes.slice(0, 1);
      const ownerRole = requireBoard(nextState).operatives[pos.ownerOperativeId]?.role ?? frame.defenderRole;
      for (const combatModeDef of modesToTry) {
        const checkCtx = {
          trigger: "on_character_combat" as const,
          activeTurnRole: state.activeTurnRole ?? frame.defenderRole,
          currentPhase: "search" as const,
          evalContext: {
            ruleContext: context,
            actorRole: ownerRole,
            environId: frame.environId,
            combatMode: mode,
          },
        };
        if (!canActivatePossessionMode(nextState, posId, combatModeDef.id, checkCtx).ok) {
          continue;
        }
        const act = activatePossessionMode(nextState, posId, combatModeDef.id, checkCtx, {
          contextTag: frame.frameId,
        });
        nextState = act.state;
        for (const se of act.sideEffects) {
          if (se.kind === "absorb_wounds") {
            if (ownerRole === frame.defenderRole) {
              defenderAbsorbedWounds += se.count;
            } else {
              attackerAbsorbedWounds += se.count;
            }
          }
        }
        // Always stop after activating one mode per item per round
        break;
      }
    }

    // Check Break-Off before rolling round (RUL-06)
    const preProfile = buildOperativeCombatProfile(
      nextState,
      {
        source: frame.source,
        environId: frame.environId,
        attackerRole: frame.attackerRole,
        attackerIds: frame.attackerIds,
        activeDefenderIds: frame.activeDefenderIds,
        mode,
        objective,
        round: frame.round,
        failedActiveBreakOff: false,
        attackerDeclaredItemIds: declaredAttackerItems,
        defenderDeclaredItemIds: declaredDefenderItems,
        creatureId,
        creatureWounds,
        speciesId,
      },
      context,
    );

    let failedActiveBreakOff = false;
    let remainingActive = [...frame.activeDefenderIds];
    let remainingInactive = [...frame.inactiveDefenderIds];
    const breakOffAllowed =
      creatureDef?.breakOff === "never"
        ? false
        : creatureDef?.breakOff === "not_first_round"
          ? frame.round > 1
          : true;

    if (breakOffAllowed && breakOffAttempt !== "none") {
      const breakMod = creatureDef?.breakOffModifier ?? 0;
      const roll = rollDieRouted(nextState.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
      nextState = { ...nextState, rng: roll.next };
      const inactiveSucceeded = roll.value <= preProfile.breakInactiveThreshold + breakMod;
      const activeSucceeded = roll.value <= preProfile.breakActiveThreshold + breakMod;

      if (breakOffAttempt === "inactive_only") {
        if (inactiveSucceeded) {
          remainingInactive = [];
        }
      } else if (breakOffAttempt === "all") {
        if (inactiveSucceeded) {
          remainingInactive = [];
        }
        if (activeSucceeded) {
          remainingActive = [];
        } else {
          // RUL-06: Failed Active Break-Off shifts +1 col on THIS immediate round
          failedActiveBreakOff = true;
        }
      }

      const ev = appendDomainEvent(nextState, "opcombat.break_off", frame.defenderRole, "public", {
        attempt: breakOffAttempt,
        roll: roll.value,
        failedActiveBreakOff,
        escapedActive: remainingActive.length === 0,
      });
      nextState = ev.state;

      if (remainingActive.length === 0 && remainingInactive.length === 0) {
        return finishCombat(nextState, { brokenOff: true, round: frame.round });
      }
    }

    // Recompute round profile with failedActiveBreakOff shift
    const profile = buildOperativeCombatProfile(
      nextState,
      {
        source: frame.source,
        environId: frame.environId,
        attackerRole: frame.attackerRole,
        attackerIds: frame.attackerIds,
        activeDefenderIds: remainingActive,
        mode,
        objective,
        round: frame.round,
        failedActiveBreakOff,
        attackerDeclaredItemIds: declaredAttackerItems,
        defenderDeclaredItemIds: declaredDefenderItems,
        creatureId,
        creatureWounds,
        speciesId,
      },
      context,
    );

    // Roll Attacker die (or 2 dice for creatures with attackDicePerRound === 2)
    const attackDiceCount = creatureDef?.attackDicePerRound ?? 1;
    let totalDefWounds = creatureDef?.autoWoundsPerRound ?? 0;
    let totalCaptures = 0;
    let lastAttRoll = 1;
    for (let d = 0; d < attackDiceCount; d += 1) {
      const attRoll = rollDieRouted(nextState.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
      nextState = { ...nextState, rng: attRoll.next };
      lastAttRoll = attRoll.value;
      const cell = lookupOperativeCrtCell(
        profile.finalColumn,
        attRoll.value,
        context.ruleset.config.tableOverrides,
      );
      const scaled = applyShieldAndMode(cell.defenderWounds, profile.defenderShieldReduction, mode);
      totalDefWounds += scaled.finalWounds;
      if (objective === "capture" && cell.defenderCapture) {
        totalCaptures += 1;
      }
    }

    // Roll Defender die (if defenders can fight back)
    let totalAttWounds = 0;
    let lastDefRoll: number | undefined;
    if (creatureDef?.defendersCanFightBack !== false) {
      const defRoll = rollDieRouted(nextState.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
      nextState = { ...nextState, rng: defRoll.next };
      lastDefRoll = defRoll.value;
      const cell = lookupOperativeCrtCell(
        profile.finalColumn,
        defRoll.value,
        context.ruleset.config.tableOverrides,
      );
      const scaled = applyShieldAndMode(cell.attackerWounds, profile.attackerShieldReduction, mode);
      totalAttWounds += scaled.finalWounds;
      if (objective === "capture" && cell.attackerCapture) {
        totalCaptures += 1;
      }
    }

    // Apply absorb_wounds (e.g., bodyguard_bot Mode 3)
    totalDefWounds = Math.max(0, totalDefWounds - defenderAbsorbedWounds);
    totalAttWounds = Math.max(0, totalAttWounds - attackerAbsorbedWounds);

    // R2-P1-9: Wire opcombat.allocateWounds when multiple active defenders must allocate >= 1 wound
    if (totalDefWounds > 0 && remainingActive.length > 1) {
      const promptAlloc = allocateId(nextState, "prompt", "prm_opcombat_wounds");
      const prompt: DecisionPrompt = {
        promptId: promptAlloc.id,
        role: frame.defenderRole,
        kind: "opcombat.allocateWounds",
        context: {
          frameId: frame.frameId,
          environId: frame.environId,
          round: frame.round,
          targetOperativeIds: remainingActive,
          requiredWounds: totalDefWounds,
        },
      };
      const waitingFrame: OperativeCombatFrame = {
        ...frame,
        activeDefenderIds: remainingActive,
        inactiveDefenderIds: remainingInactive,
        rolls: { attacker: lastAttRoll, ...(lastDefRoll !== undefined ? { defender: lastDefRoll } : {}) },
        modifiers: {
          ...frame.modifiers,
          pendingRoundOutcome: {
            totalDefWounds,
            totalAttWounds,
            totalCaptures,
            columnLabel: profile.finalColumnLabel,
            lastAttRoll,
            ...(lastDefRoll !== undefined ? { lastDefRoll } : {}),
          },
        },
        returnStage: "allocate_wounds",
      };
      const rolledEv = appendDomainEvent(promptAlloc.state, "opcombat.rolled", frame.attackerRole, "public", {
        environId: frame.environId,
        round: frame.round,
        mode: frame.weaponMode,
        objective: frame.objective ?? "kill",
        attackerRole: frame.attackerRole,
        defenderRole: frame.defenderRole,
        source: frame.source,
        creatureId: creatureDef?.id ?? null,
        column: profile.finalColumnLabel,
        attackerRoll: lastAttRoll,
        defenderRoll: lastDefRoll ?? null,
        defenderWounds: totalDefWounds,
        attackerWounds: totalAttWounds,
        captures: totalCaptures,
      });
      return {
        state: rolledEv.state,
        step: { kind: "await", frame: waitingFrame, decision: { mode: "single", prompt } },
      };
    }

    return finalizeCombatRound(
      nextState,
      frame,
      remainingActive,
      remainingInactive,
      totalDefWounds,
      totalAttWounds,
      totalCaptures,
      profile.finalColumnLabel,
      lastAttRoll,
      lastDefRoll,
      undefined,
      creatureDef,
      speciesDef,
      creatureWounds,
      context,
      finishCombat,
    );
  }

  // Stage 3b: Receive `opcombat.allocateWounds` and finish round
  if (
    frame.returnStage === "allocate_wounds" &&
    input.kind === "action" &&
    input.action.kind === "opcombat.allocateWounds"
  ) {
    const pending = frame.modifiers["pendingRoundOutcome"] as
      | {
          readonly totalDefWounds: number;
          readonly totalAttWounds: number;
          readonly totalCaptures: number;
          readonly columnLabel: string;
          readonly lastAttRoll: number;
          readonly lastDefRoll?: number;
        }
      | undefined;
    if (pending === undefined) {
      return finishCombat(state, { completed: true });
    }
    const allocations = input.action.payload["allocations"] as Readonly<Record<string, number>> | undefined;
    return finalizeCombatRound(
      state,
      frame,
      frame.activeDefenderIds,
      frame.inactiveDefenderIds,
      pending.totalDefWounds,
      pending.totalAttWounds,
      pending.totalCaptures,
      pending.columnLabel,
      pending.lastAttRoll,
      pending.lastDefRoll,
      allocations,
      creatureDef,
      speciesDef,
      creatureWounds,
      context,
      finishCombat,
    );
  }

  return finishCombat(state, { completed: true });
};

function finalizeCombatRound(
  initialState: GameState,
  frame: OperativeCombatFrame,
  remainingActive: readonly OperativeId[],
  remainingInactive: readonly OperativeId[],
  totalDefWounds: number,
  totalAttWounds: number,
  totalCaptures: number,
  columnLabel: string,
  lastAttRoll: number,
  lastDefRoll: number | undefined,
  defenderAllocations: Readonly<Record<string, number>> | undefined,
  creatureDef: CreatureDef | undefined,
  speciesDef: ReturnType<typeof findSpeciesDef>,
  creatureWounds: number,
  context: RuleContext,
  finishCombat: (
    curState: GameState,
    payload: Readonly<Record<string, unknown>>,
  ) => { readonly state: GameState; readonly step: ReturnType<FrameHandler<"operative_combat">>["step"] },
): { readonly state: GameState; readonly step: ReturnType<FrameHandler<"operative_combat">>["step"] } {
  let nextState = initialState;
  const objective = frame.objective ?? "kill";

  // Apply wounds to Defenders FIRST (before capture selection)
  const defWoundRes = applyWoundsToOperatives(
    nextState,
    remainingActive,
    totalDefWounds,
    defenderAllocations,
    context,
  );
  nextState = defWoundRes.state;

  // Apply wounds to Attackers (operatives / creature / squad / residents)
  let attackersEliminated = false;
  let nextCreatureWounds = creatureWounds;
  let survivingAttackerIds: readonly string[] = frame.attackerIds;

  if (frame.source === "operatives") {
    // R2-P2-8: Only living attackers can absorb wounds
    const currentLivingAtt = frame.attackerIds.filter((id) => {
      const o = requireBoard(nextState).operatives[id];
      return o !== undefined && o.lane !== "eliminated" && o.lane !== "prisoner";
    });
    const attWoundRes = applyWoundsToOperatives(
      nextState,
      currentLivingAtt,
      totalAttWounds,
      undefined,
      context,
    );
    nextState = attWoundRes.state;
    const livingAttAfter = currentLivingAtt.filter((id) => {
      const o = requireBoard(nextState).operatives[id];
      return o !== undefined && o.lane !== "eliminated" && o.lane !== "prisoner";
    });
    survivingAttackerIds = livingAttAfter;
    attackersEliminated = livingAttAfter.length === 0;
  } else if (frame.source === "creature" || frame.source === "security_drones") {
    if (creatureDef?.selfWoundColumn !== undefined) {
      const selfRoll = rollDieRouted(nextState.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
      nextState = { ...nextState, rng: selfRoll.next };
      totalAttWounds += lookupOperativeCrtCell(
        creatureDef.selfWoundColumn,
        selfRoll.value,
        context.ruleset.config.tableOverrides,
      ).attackerWounds;
    }
    nextCreatureWounds += totalAttWounds;
    if (creatureDef !== undefined) {
      const stats = computeCreatureEffectiveStats(
        creatureDef,
        frame.round,
        nextCreatureWounds,
        remainingActive,
        nextState,
        context,
      );
      attackersEliminated = nextCreatureWounds >= stats.endurance;
    }
  } else if (frame.source === "squad" && frame.attackerRole !== null) {
    // Squad endurance check (military units are immune to Squad losses)
    // R2-P2-9: Pass real leader flag to lookupSquadProfile!
    const curBoard = requireBoard(nextState);
    const units = getUnitsInEnviron(curBoard, frame.environId, frame.attackerRole);
    let milStr = 0;
    for (const u of units) {
      milStr += findUnitTemplateDef(context.campaign, u.templateId)?.environCombat ?? 0;
    }
    const hasLeader =
      frame.modifiers["hasLeaderBonus"] === true ||
      getOperativesInEnviron(curBoard, frame.environId, frame.attackerRole, "military_stack").some((o) => {
        const c = findCharacterDef(context.campaign, o.id);
        return c !== undefined && !o.disabledThisPhase && getEffectiveOperativeStat(o, c, "leadership") >= 1;
      });
    const squadEndurance = lookupSquadProfile(
      Math.max(1, milStr),
      hasLeader,
      context.ruleset.config.tableOverrides,
    ).endurance;
    nextCreatureWounds += totalAttWounds;
    attackersEliminated = nextCreatureWounds >= squadEndurance;
  } else if (frame.source === "hostile_residents" && speciesDef !== undefined) {
    nextCreatureWounds += totalAttWounds;
    attackersEliminated = nextCreatureWounds >= speciesDef.endurance;
  }

  // Apply captures from surviving Active Defenders (up to 2/round)
  const newCaptives: OperativeId[] = [...frame.combatCaptiveIds];
  const prevConfiscated =
    (frame.modifiers["confiscatedByCaptive"] as Readonly<Record<string, readonly PossessionId[]>> | undefined) ??
    {};
  const nextConfiscated: Record<string, readonly PossessionId[]> = { ...prevConfiscated };

  if (objective === "capture" && totalCaptures > 0 && !attackersEliminated) {
    const survivingActive = remainingActive.filter((id) => {
      const o = requireBoard(nextState).operatives[id];
      return o !== undefined && o.lane !== "eliminated" && o.lane !== "prisoner";
    });
    const pool = [...survivingActive];
    const captor = frame.attackerRole ?? oppositeRole(frame.defenderRole);
    for (let c = 0; c < totalCaptures && pool.length > 0; c += 1) {
      const draw = nextIntRouted(nextState.rng, 0, pool.length - 1, { legacyStream: "dice", v3Domain: "combat" });
      nextState = { ...nextState, rng: draw.next };
      const [picked] = pool.splice(draw.value, 1);
      if (picked === undefined) break;
      // Record owned possessions before capture disposal so same-combat negation can restore them (R2-P3)
      const ownedBefore = Object.values(requireBoard(nextState).possessions)
        .filter((p) => p.zone === "owned" && p.ownerOperativeId === picked)
        .map((p) => p.id)
        .sort(compareOrdinal);
      if (ownedBefore.length > 0) {
        nextConfiscated[picked] = ownedBefore;
      }
      const disposed = disposeOperativeEquipment(nextState, picked, "captured", context, {
        captorRole: captor,
      });
      nextState = disposed.state;
      // R2-P1-8: Assign captor guard on combat capture
      const guardId = findCaptorGuardId(nextState, frame.environId, captor, survivingAttackerIds);
      const b2 = requireBoard(nextState);
      nextState = clearDanglingPrisonerGuards({
        ...nextState,
        board: {
          ...b2,
          operatives: {
            ...b2.operatives,
            [picked]: {
              ...b2.operatives[picked]!,
              lane: "prisoner",
              detected: false,
              guardedById: guardId,
            },
          },
        },
      });
      newCaptives.push(picked);
    }
  }

  // Same-combat capture negation: if attackers eliminated in ANY round of this combat, negate ALL captures & return confiscated gear!
  if (attackersEliminated && newCaptives.length > 0) {
    nextState = negateCombatCaptures(nextState, newCaptives, frame.environId, nextConfiscated);
  }

  // Creature onDefeated / onSurvivesRound hooks
  if ((frame.source === "creature" || frame.source === "security_drones") && creatureDef !== undefined) {
    const effects = attackersEliminated ? creatureDef.onDefeated
      : creatureDef.onSurvivesRound?.find(h => h.round === frame.round)?.effects;
    if (effects?.length) {
      const groupId = frame.modifiers["groupId"];
      const outcome = executeEffects(effects, nextState, {
        ruleContext: context, actorRole: frame.defenderRole, environId: frame.environId,
        ...(typeof groupId === "string" && { groupId }),
      });
      nextState = outcome.state;
      for (const effect of outcome.sideEffects) {
        if (effect.kind !== "bonus_draws_delta" || !effect.groupId) continue;
        const board = requireBoard(nextState);
        const group = board.missionGroups[effect.groupId];
        if (!group) continue;
        nextState = { ...nextState, board: { ...board, missionGroups: { ...board.missionGroups,
          [group.id]: { ...group, bonusDrawDelta: (group.bonusDrawDelta ?? 0) + effect.delta },
        } } };
      }
    }
  }

  // R2-P2-1: Expire combat_round modifiers at end of round
  const roundExp = expireModifiersForPhase(nextState, ["combat_round"], {
    ruleContext: context,
    actorRole: frame.defenderRole,
    environId: frame.environId,
  });
  nextState = roundExp.state;

  const roundEv = appendDomainEvent(nextState, "opcombat.round_resolved", frame.attackerRole, "public", {
    environId: frame.environId,
    round: frame.round,
    mode: frame.weaponMode,
    objective,
    attackerRole: frame.attackerRole,
    defenderRole: frame.defenderRole,
    source: frame.source,
    creatureId: creatureDef?.id ?? null,
    column: columnLabel,
    attackerRoll: lastAttRoll,
    defenderRoll: lastDefRoll ?? null,
    defenderWounds: totalDefWounds,
    attackerWounds: totalAttWounds,
    captures: attackersEliminated ? 0 : totalCaptures,
    attackersEliminated,
  });
  nextState = roundEv.state;

  // Check combat termination
  const stillStandingDefenders = [...remainingActive, ...remainingInactive].filter((id) => {
    const o = requireBoard(nextState).operatives[id];
    return o !== undefined && o.lane !== "eliminated" && o.lane !== "prisoner";
  });
  const hitMaxRounds = creatureDef?.maxRounds !== undefined && frame.round >= creatureDef.maxRounds;

  if (attackersEliminated || stillStandingDefenders.length === 0 || hitMaxRounds) {
    return finishCombat(nextState, {
      rounds: frame.round,
      attackersEliminated,
      defendersRemaining: stillStandingDefenders.length,
      captives: attackersEliminated ? [] : newCaptives,
    });
  }

  // Continue to next round (R2-P2-8: prune eliminated attackers!)
  const { pendingRoundOutcome: _omit, ...restModifiers } = frame.modifiers;
  const nextRoundFrame: OperativeCombatFrame = {
    ...frame,
    attackerIds: survivingAttackerIds,
    defenderIds: stillStandingDefenders,
    activeDefenderIds: stillStandingDefenders,
    inactiveDefenderIds: [],
    round: frame.round + 1,
    modifiers: {
      ...restModifiers,
      creatureWounds: nextCreatureWounds,
      confiscatedByCaptive: nextConfiscated,
    },
    rolls: { attacker: lastAttRoll, ...(lastDefRoll !== undefined ? { defender: lastDefRoll } : {}) },
    combatCaptiveIds: newCaptives,
    returnStage: "posture",
  };
  return {
    state: nextState,
    step: { kind: "continue", frame: nextRoundFrame },
  };
}
