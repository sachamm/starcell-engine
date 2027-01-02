import { compareOrdinal } from "../../core/canonical.js";
import type { DomainEvent } from "../../core/events.js";
import type { OperativeId, PossessionId, Role } from "../../core/ids.js";
import type { GameState, OperativeState } from "../../core/state.js";
import type { RuleContext } from "../contracts.js";
import {
  appendDomainEvent,
  findCharacterDef,
  getOperativesInEnviron,
  requireBoard,
} from "../effects/helpers.js";
import { executeEffects } from "../effects/interpreter.js";
import { activatePossessionMode, canActivatePossessionMode } from "../possessions/activation.js";
import type { ProvinceBoard } from "../province/types.js";
import { isOperableOwnedPossession } from "../queries/possessions.js";
import { activationPhaseOf } from "../queries/province-phases.js";

function driftAllowsMaintenance(context?: RuleContext): boolean {
  if (context === undefined) return true;
  const { corrections } = context.ruleset.config;
  return corrections.driftAllowsMaintenanceActions ?? corrections.clarificationProfile !== "strict_baseline";
}

function isHealableLocation(op: OperativeState, isProvince: boolean, context?: RuleContext): boolean {
  if (op.environId !== null) return true;
  if (!isProvince) return false;
  if (op.planetId != null) return true;
  if (op.driftSystemId != null) return driftAllowsMaintenance(context);
  return false;
}

function areInSameProvinceHealingStack(
  state: GameState,
  a: OperativeState,
  b: OperativeState,
  context?: RuleContext,
): boolean {
  if (a.role !== b.role || a.lane !== b.lane) return false;
  if (a.lane !== "military_stack" && a.lane !== "mission_stack") return false;
  if (a.environId !== null || b.environId !== null) {
    return a.environId !== null && a.environId === b.environId;
  }
  if (a.planetId != null || b.planetId != null) {
    return a.planetId != null && a.planetId === b.planetId && a.orbitalStackKind === b.orbitalStackKind;
  }
  if (a.driftSystemId != null && b.driftSystemId != null) {
    if (!driftAllowsMaintenance(context)) return false;
    const pBoard = requireBoard(state) as ProvinceBoard;
    const stacks = Object.values(pBoard.province.driftStacks ?? {});
    return stacks.some(
      (entry) => entry.operativeIds.includes(a.id) && entry.operativeIds.includes(b.id),
    );
  }
  return false;
}

function getSameProvinceHealingStackOperatives(
  state: GameState,
  anchor: OperativeState,
  context?: RuleContext,
): OperativeState[] {
  const board = requireBoard(state);
  return Object.values(board.operatives).filter((op) =>
    areInSameProvinceHealingStack(state, anchor, op, context),
  );
}

/**
 * Natural Healing at End of Player Turn (SS-HEAL-01, ERR-21):
 * Any wounded Phasing operative — INCLUDING wounded Phasing prisoners (ERR-21) —
 * with `actedThisTurn === false` erases all wounds.
 * Passive transport passengers, military escorts, undisturbed prisoners, and involuntary
 * defenders in Search Phase B (RUL-14) do NOT set `actedThisTurn = true`.
 */
export function applyEndOfTurnNaturalHealing(
  state: GameState,
  phasingRole: Role,
  context?: RuleContext,
): { readonly state: GameState; readonly healedIds: readonly OperativeId[]; readonly events: readonly DomainEvent[] } {
  const board = requireBoard(state);
  const isProvince = board.province !== undefined;
  const nextOps = { ...board.operatives };
  const healedIds: OperativeId[] = [];

  const opsList = isProvince
    ? Object.values(board.operatives)
    : Object.values(board.operatives).sort((a, b) => compareOrdinal(a.id, b.id));
  for (const op of opsList) {
    if (op.role !== phasingRole) continue;
    if (op.lane === "eliminated" || op.lane === "reserve") continue;
    if (op.wounds <= 0) continue;
    if (op.actedThisTurn) continue;
    if (isProvince && op.driftSystemId != null && !driftAllowsMaintenance(context)) continue;

    // Includes military_stack, mission_stack, in_transit, AND undisturbed prisoner (ERR-21)
    nextOps[op.id] = { ...op, wounds: 0 };
    healedIds.push(op.id);
  }

  let sovereignsChanged = false;
  let nextProvince = board.province;
  if (isProvince) {
    const pBoard = board as ProvinceBoard;
    const nextSovs = { ...pBoard.province.sovereigns };
    for (const [sovId, sov] of Object.entries(pBoard.province.sovereigns)) {
      const role = sov.controller ?? sov.activeRole;
      if (
        role === phasingRole &&
        (sov.status === "summoned" || (sov.status === undefined && sov.activated && !sov.capturedOrRemoved && !sov.assassinated)) &&
        (sov.wounds ?? 0) > 0 &&
        !sov.performedActiveActionThisTurn
      ) {
        nextSovs[sovId] = { ...sov, wounds: 0 };
        sovereignsChanged = true;
      }
    }
    if (sovereignsChanged) {
      nextProvince = { ...pBoard.province, sovereigns: nextSovs };
    }
  }

  if (healedIds.length === 0 && !sovereignsChanged) {
    return { state, healedIds: [], events: [] };
  }

  const nextState: GameState = {
    ...state,
    board: {
      ...board,
      operatives: nextOps,
      ...(nextProvince !== undefined ? { province: nextProvince } : {}),
    },
  };
  if (healedIds.length === 0) {
    return { state: nextState, healedIds: [], events: [] };
  }
  const ev = appendDomainEvent(nextState, "turn.natural_healing", phasingRole, "public", {
    role: phasingRole,
    healedIds,
  });
  return { state: ev.state, healedIds, events: [ev.event] };
}

/**
 * Start-of-Turn Active Healing (SS-HEAL-02):
 * Optional Medic operative (declarative `turn_start` trait with `heal_operatives`) or declared
 * `field_medikit` heals all wounds on wounded friendly operatives in the SAME stack
 * (same Environ / same Orbit stack / same Drift entry; never prisoners; Medic may heal self and still act).
 */
export function applyStartOfTurnActiveHealing(
  state: GameState,
  phasingRole: Role,
  healer:
    | { readonly kind: "medic"; readonly operativeId: OperativeId }
    | { readonly kind: "possession"; readonly possessionId: PossessionId; readonly modeId: string },
  context: RuleContext,
): { readonly state: GameState; readonly events: readonly DomainEvent[] } {
  const board = requireBoard(state);
  const isProvince = board.province !== undefined;

  if (healer.kind === "medic") {
    const op = board.operatives[healer.operativeId];
    const charDef = findCharacterDef(context.campaign, op?.characterDefId ?? healer.operativeId);
    if (
      op === undefined ||
      charDef === undefined ||
      op.role !== phasingRole ||
      op.disabledThisPhase ||
      !isHealableLocation(op, isProvince, context) ||
      (op.lane !== "military_stack" && op.lane !== "mission_stack")
    ) {
      return { state, events: [] };
    }
    const healTrait = charDef.traits?.find(
      (t) => t.trigger === "turn_start" && t.effects.some((e) => e.kind === "heal_operatives"),
    );
    if (healTrait === undefined) {
      return { state, events: [] };
    }
    if (op.environId !== null) {
      const res = executeEffects(healTrait.effects, state, {
        ruleContext: context,
        actorRole: phasingRole,
        actorOperativeId: op.id,
        environId: op.environId,
        sourceId: healTrait.id,
      });
      return { state: res.state, events: res.events };
    }
    // Province orbit / drift active healing (strictly same orbit stack or same drift entry)
    const sameStack = getSameProvinceHealingStackOperatives(state, op, context);
    const nextOps = { ...board.operatives };
    const healedIds: OperativeId[] = [];
    for (const target of sameStack) {
      if (target.wounds <= 0) continue;
      let nextWounds = target.wounds;
      for (const eff of healTrait.effects) {
        if (eff.kind === "heal_operatives") {
          nextWounds = eff.amount === "all" ? 0 : Math.max(0, nextWounds - eff.amount);
        }
      }
      if (nextWounds !== target.wounds) {
        nextOps[target.id] = { ...target, wounds: nextWounds };
        healedIds.push(target.id);
      }
    }
    if (healedIds.length === 0) return { state, events: [] };
    const nextState: GameState = {
      ...state,
      board: { ...board, operatives: nextOps },
    };
    const ev = appendDomainEvent(nextState, "operatives.healed", phasingRole, "public", {
      environId: null,
      planetId: op.planetId ?? null,
      driftSystemId: op.driftSystemId ?? null,
      lane: op.lane,
      healedIds,
    });
    return { state: ev.state, events: [ev.event] };
  }

  // Possession-based healing (e.g. field_medikit, breakdown on 6)
  const pos = board.possessions[healer.possessionId];
  if (
    pos === undefined ||
    pos.ownerOperativeId === null ||
    (isProvince ? !isOperableOwnedPossession(pos) : pos.zone !== "owned")
  ) {
    return { state, events: [] };
  }
  const owner = board.operatives[pos.ownerOperativeId];
  if (
    owner === undefined ||
    owner.role !== phasingRole ||
    owner.disabledThisPhase ||
    !isHealableLocation(owner, isProvince, context) ||
    (owner.lane !== "military_stack" && owner.lane !== "mission_stack")
  ) {
    return { state, events: [] };
  }

  const currentPhase = board.province === undefined ? "movement" : activationPhaseOf(state.phase);
  if (currentPhase === "none") return { state, events: [] };

  const posDef = context.campaign.possessions.possessions.find((p) => p.id === healer.possessionId);
  const modeDef = posDef?.modes.find((m) => m.id === healer.modeId);
  const checkCtx = {
    trigger: "turn_start" as const,
    activeTurnRole: phasingRole,
    currentPhase,
    evalContext: {
      ruleContext: context,
      actorRole: phasingRole,
      actorOperativeId: owner.id,
      ...(owner.environId !== null ? { environId: owner.environId } : {}),
    },
  };

  if (owner.environId !== null) {
    const res = activatePossessionMode(state, healer.possessionId, healer.modeId, checkCtx);
    return { state: res.state, events: res.events };
  }

  // Province orbit / drift possession healing
  if (!canActivatePossessionMode(state, healer.possessionId, healer.modeId, checkCtx).ok) {
    return { state, events: [] };
  }
  const act = activatePossessionMode(state, healer.possessionId, healer.modeId, checkCtx);
  let nextState = act.state;
  const events: DomainEvent[] = [...act.events];
  const curBoard = requireBoard(nextState);
  const curOwner = curBoard.operatives[owner.id];
  if (curOwner !== undefined && modeDef !== undefined) {
    const sameStack = getSameProvinceHealingStackOperatives(nextState, curOwner, context);
    const nextOps = { ...curBoard.operatives };
    const healedIds: OperativeId[] = [];
    for (const target of sameStack) {
      if (target.wounds <= 0) continue;
      let nextWounds = target.wounds;
      for (const eff of modeDef.effects) {
        if (eff.kind === "heal_operatives") {
          nextWounds = eff.amount === "all" ? 0 : Math.max(0, nextWounds - eff.amount);
        }
      }
      if (nextWounds !== target.wounds) {
        nextOps[target.id] = { ...target, wounds: nextWounds };
        healedIds.push(target.id);
      }
    }
    if (healedIds.length > 0) {
      nextState = {
        ...nextState,
        board: { ...curBoard, operatives: nextOps },
      };
      const ev = appendDomainEvent(nextState, "operatives.healed", phasingRole, "public", {
        environId: null,
        planetId: curOwner.planetId ?? null,
        driftSystemId: curOwner.driftSystemId ?? null,
        lane: curOwner.lane,
        healedIds,
      });
      nextState = ev.state;
      events.push(ev.event);
    }
  }
  return { state: nextState, events };
}

/**
 * Checks whether an operative is eligible for active start-of-turn healing right now.
 */
export function isEligibleForActiveHealing(
  state: GameState,
  operativeId: OperativeId,
  context: RuleContext,
): boolean {
  const board = requireBoard(state);
  const isProvince = board.province !== undefined;
  const target = board.operatives[operativeId];
  if (
    target === undefined ||
    target.wounds <= 0 ||
    !isHealableLocation(target, isProvince, context) ||
    (target.lane !== "military_stack" && target.lane !== "mission_stack")
  ) {
    return false;
  }
  const sameStack =
    target.environId !== null
      ? getOperativesInEnviron(board, target.environId, target.role, target.lane)
      : getSameProvinceHealingStackOperatives(state, target, context);
  for (const op of sameStack) {
    if (isProvince && op.disabledThisPhase) continue;
    const charDef = findCharacterDef(context.campaign, op.characterDefId ?? op.id);
    if (
      charDef?.traits?.some(
        (t) => t.trigger === "turn_start" && t.effects.some((e) => e.kind === "heal_operatives"),
      )
    ) {
      return true;
    }
    for (const pos of Object.values(board.possessions)) {
      const operable = isProvince
        ? isOperableOwnedPossession(pos) && pos.ownerOperativeId === op.id
        : pos.zone === "owned" && pos.ownerOperativeId === op.id;
      if (operable) {
        const def = context.campaign.possessions.possessions.find((p) => p.id === pos.id);
        if (
          def?.modes.some(
            (m) => m.trigger === "turn_start" && m.effects.some((e) => e.kind === "heal_operatives"),
          )
        ) {
          return true;
        }
      }
    }
  }
  return false;
}
