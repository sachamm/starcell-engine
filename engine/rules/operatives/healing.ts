import { compareOrdinal } from "../../core/canonical.js";
import type { DomainEvent } from "../../core/events.js";
import type { OperativeId, PossessionId, Role } from "../../core/ids.js";
import type { GameState } from "../../core/state.js";
import type { RuleContext } from "../contracts.js";
import {
  appendDomainEvent,
  findCharacterDef,
  getOperativesInEnviron,
  requireBoard,
} from "../effects/helpers.js";
import { executeEffects } from "../effects/interpreter.js";
import { activatePossessionMode } from "../possessions/activation.js";
import { activationPhaseOf } from "../queries/province-phases.js";

/**
 * Natural Healing at End of Player Turn (SS-HEAL-01, ERR-21):
 * Any wounded Phasing operative — INCLUDING wounded Phasing prisoners (ERR-21) —
 * with `actedThisTurn === false` erases all wounds.
 * Passive transport passengers, military escorts, and involuntary defenders in Search Phase B
 * (RUL-14) do NOT set `actedThisTurn = true`.
 */
export function applyEndOfTurnNaturalHealing(
  state: GameState,
  phasingRole: Role,
): { readonly state: GameState; readonly healedIds: readonly OperativeId[]; readonly events: readonly DomainEvent[] } {
  const board = requireBoard(state);
  const nextOps = { ...board.operatives };
  const healedIds: OperativeId[] = [];

  const sortedOps = Object.values(board.operatives).sort((a, b) => compareOrdinal(a.id, b.id));
  for (const op of sortedOps) {
    if (op.role !== phasingRole) continue;
    if (op.lane === "eliminated" || op.lane === "reserve") continue;
    if (op.wounds <= 0) continue;
    if (op.actedThisTurn) continue;

    // Includes military_stack, mission_stack, in_transit, AND prisoner (ERR-21)
    nextOps[op.id] = { ...op, wounds: 0 };
    healedIds.push(op.id);
  }

  if (healedIds.length === 0) {
    return { state, healedIds: [], events: [] };
  }

  const nextState: GameState = {
    ...state,
    board: {
      ...board,
      operatives: nextOps,
    },
  };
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
 * (same Environ + same `military_stack`/`mission_stack`; never prisoners; Medic may heal self and still act).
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

  if (healer.kind === "medic") {
    const op = board.operatives[healer.operativeId];
    const charDef = findCharacterDef(context.campaign, healer.operativeId);
    if (
      op === undefined ||
      charDef === undefined ||
      op.role !== phasingRole ||
      op.environId === null ||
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
    const res = executeEffects(healTrait.effects, state, {
      ruleContext: context,
      actorRole: phasingRole,
      actorOperativeId: op.id,
      environId: op.environId,
      sourceId: healTrait.id,
    });
    return { state: res.state, events: res.events };
  }

  // Possession-based healing (e.g. field_medikit, breakdown on 6)
  const pos = board.possessions[healer.possessionId];
  if (pos === undefined || pos.zone !== "owned" || pos.ownerOperativeId === null) {
    return { state, events: [] };
  }
  const owner = board.operatives[pos.ownerOperativeId];
  if (
    owner === undefined ||
    owner.role !== phasingRole ||
    owner.environId === null ||
    (owner.lane !== "military_stack" && owner.lane !== "mission_stack")
  ) {
    return { state, events: [] };
  }

  const currentPhase = board.province === undefined ? "movement" : activationPhaseOf(state.phase);
  if (currentPhase === "none") return { state, events: [] };

  const res = activatePossessionMode(state, healer.possessionId, healer.modeId, {
    trigger: "turn_start",
    activeTurnRole: phasingRole,
    currentPhase,
    evalContext: {
      ruleContext: context,
      actorRole: phasingRole,
      actorOperativeId: owner.id,
      environId: owner.environId,
    },
  });
  return { state: res.state, events: res.events };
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
  const target = board.operatives[operativeId];
  if (
    target === undefined ||
    target.wounds <= 0 ||
    target.environId === null ||
    (target.lane !== "military_stack" && target.lane !== "mission_stack")
  ) {
    return false;
  }
  const sameStack = getOperativesInEnviron(board, target.environId, target.role, target.lane);
  for (const op of sameStack) {
    const charDef = findCharacterDef(context.campaign, op.id);
    if (
      charDef?.traits?.some(
        (t) => t.trigger === "turn_start" && t.effects.some((e) => e.kind === "heal_operatives"),
      )
    ) {
      return true;
    }
    for (const pos of Object.values(board.possessions)) {
      if (pos.zone === "owned" && pos.ownerOperativeId === op.id) {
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
