import type { ActivationWindow, PossessionMode, TriggerTiming } from "../../core/campaign.js";
import type { DomainEvent } from "../../core/events.js";
import type { OperativeId, PossessionId, Role } from "../../core/ids.js";
import { rollDieRouted } from "../../core/rng-adapter.js";
import type { GameState } from "../../core/state.js";
import type { RuleContext } from "../contracts.js";
import { evaluateCondition } from "../effects/conditions.js";
import { appendDomainEvent, findPossessionDef, requireBoard } from "../effects/helpers.js";
import { executeEffects } from "../effects/interpreter.js";
import type { EffectChoices, EffectEvalContext, EffectSideEffect } from "../effects/types.js";
import { disposeReturnToDeck } from "./disposal.js";

export interface ActivationCheckContext {
  readonly trigger: TriggerTiming;
  readonly activeTurnRole: Role;
  readonly currentPhase: "movement" | "search" | "mission";
  readonly evalContext: EffectEvalContext;
}

interface FlightContext {
  readonly pilotId?: OperativeId;
  readonly passengerIds?: readonly OperativeId[];
  readonly operativeIds?: readonly OperativeId[];
  readonly cohortIds?: readonly OperativeId[];
  readonly survivorIds?: readonly OperativeId[];
  readonly declaredItemIds?: readonly PossessionId[];
}

function isDeclaredFlightUse(state: GameState, ownerId: OperativeId, itemId: PossessionId, check: ActivationCheckContext) {
  if (!state.board?.province || check.currentPhase !== "movement" ||
    (check.trigger !== "on_detection_check" && check.trigger !== "on_activated_use")) return false;
  const frame = state.frameStack?.findLast(f => f.kind === "detection" || f.kind === "movement" ||
    f.kind === "province_transit_interrupt" || f.kind === "province_interplanetary_move" ||
    f.kind === "province_offmap_entry" || f.kind === "province_drift_recovery");
  if (!frame) return false;
  const context = frame as FlightContext & { readonly flight?: FlightContext };
  const flight = context.flight ?? context;
  return !!flight.declaredItemIds?.includes(itemId) && (flight.pilotId === ownerId ||
    !!flight.survivorIds?.includes(ownerId) || !!flight.passengerIds?.includes(ownerId) ||
    !!flight.operativeIds?.includes(ownerId) || !!flight.cohortIds?.includes(ownerId));
}

function matchesActivationWindows(
  windows: readonly ActivationWindow[] | undefined,
  actorRole: Role,
  activeTurnRole: Role,
  currentPhase: "movement" | "search" | "mission",
): boolean {
  if (windows === undefined || windows.length === 0) {
    return true;
  }
  return windows.some((w) => {
    const turnMatch =
      w.turn === "any" ||
      (w.turn === "actor" && actorRole === activeTurnRole) ||
      (w.turn === "opponent" && actorRole !== activeTurnRole);
    return turnMatch && w.phase === currentPhase;
  });
}

/**
 * Checks if a possession mode can be activated/declared right now,
 * enforcing ownership, trigger timing, activationWindows, usesPerPhase (ERR-08), and `when`.
 */
export function canActivatePossessionMode(
  state: GameState,
  possessionId: PossessionId,
  modeId: string,
  check: ActivationCheckContext,
): { readonly ok: true; readonly mode: PossessionMode } | { readonly ok: false; readonly reason: string } {
  const board = requireBoard(state);
  const pos = board.possessions[possessionId];
  if (pos === undefined || pos.zone !== "owned" || pos.ownerOperativeId === null) {
    return { ok: false, reason: "Possession is not currently owned by an active operative." };
  }
  const owner = board.operatives[pos.ownerOperativeId];
  if (
    owner === undefined ||
    (owner.lane !== "military_stack" && owner.lane !== "mission_stack" &&
      !(owner.lane === "in_transit" && isDeclaredFlightUse(state, owner.id, possessionId, check))) ||
    owner.disabledThisPhase
  ) {
    return { ok: false, reason: "Possession owner is not active." };
  }

  const def = findPossessionDef(check.evalContext.ruleContext.campaign, possessionId);
  if (def === undefined) {
    return { ok: false, reason: "Possession definition not found." };
  }
  const mode = def.modes.find((m) => m.id === modeId);
  if (mode === undefined) {
    return { ok: false, reason: `Mode "${modeId}" does not exist on possession "${possessionId}".` };
  }
  if (mode.trigger !== check.trigger && mode.trigger !== "passive") {
    return { ok: false, reason: `Mode "${modeId}" cannot trigger on "${check.trigger}".` };
  }

  if (
    !matchesActivationWindows(
      mode.activationWindows,
      owner.role,
      check.activeTurnRole,
      check.currentPhase,
    )
  ) {
    return { ok: false, reason: `Mode "${modeId}" is outside its legal activation window.` };
  }

  const maxUses = mode.durability.usesPerPhase;
  if (maxUses !== undefined) {
    const used = pos.usedThisPhaseCount[modeId] ?? 0;
    if (used >= maxUses) {
      return { ok: false, reason: `Mode "${modeId}" has reached its per-phase usage limit.` };
    }
  }

  const evalCtx: EffectEvalContext = {
    ...check.evalContext,
    actorRole: owner.role,
    actorOperativeId: owner.id,
    ...(owner.environId !== null ? { environId: owner.environId } : {}),
    sourceId: possessionId,
  };

  if (mode.when !== undefined && !evaluateCondition(mode.when, state, evalCtx)) {
    return { ok: false, reason: `Mode "${modeId}" prerequisites are not met.` };
  }

  return { ok: true, mode };
}

export interface ActivationResult {
  readonly state: GameState;
  readonly sideEffects: readonly EffectSideEffect[];
  readonly events: readonly DomainEvent[];
  readonly brokeDown: boolean;
  readonly breakdownRoll: number | null;
}

/**
 * Declares and executes a possession mode, applying its Appendix A effects and enforcing
 * ModeDurability (`permanent`, `single_use`, `breakdown` with `per_use` vs `per_combat` per RUL-16).
 */
export function activatePossessionMode(
  state: GameState,
  possessionId: PossessionId,
  modeId: string,
  check: ActivationCheckContext,
  options?: {
    readonly contextTag?: string;
    readonly choices?: EffectChoices;
    readonly skipPersistingStatModifiers?: boolean;
  },
): ActivationResult {
  const eligibility = canActivatePossessionMode(state, possessionId, modeId, check);
  if (!eligibility.ok) {
    return { state, sideEffects: [], events: [], brokeDown: false, breakdownRoll: null };
  }

  const { mode } = eligibility;
  const board = requireBoard(state);
  const pos = board.possessions[possessionId]!;
  const owner = board.operatives[pos.ownerOperativeId!]!;

  // Mark declared + increment usesPerPhase counter
  const nextUsedCount = (pos.usedThisPhaseCount[modeId] ?? 0) + 1;
  let nextState: GameState = {
    ...state,
    board: {
      ...board,
      possessions: {
        ...board.possessions,
        [possessionId]: {
          ...pos,
          declaredInContext: options?.contextTag ?? check.trigger,
          usedThisPhaseCount: {
            ...pos.usedThisPhaseCount,
            [modeId]: nextUsedCount,
          },
        },
      },
    },
  };

  const evalCtx: EffectEvalContext = {
    ...check.evalContext,
    actorRole: owner.role,
    actorOperativeId: owner.id,
    ...(owner.environId !== null ? { environId: owner.environId } : {}),
    sourceId: possessionId,
    ...(options?.choices !== undefined ? { choices: options.choices } : {}),
  };

  const effectsToRun = options?.skipPersistingStatModifiers
    ? mode.effects.filter((effect) => effect.kind !== "modify_stat")
    : mode.effects;
  const executed = executeEffects(effectsToRun, nextState, evalCtx);
  nextState = executed.state;
  const events: DomainEvent[] = [...executed.events];

  let brokeDown = false;
  let breakdownRoll: number | null = null;

  // Enforce ModeDurability (note: effectStillApplies is always true on breakdown)
  if (mode.durability.kind === "single_use") {
    if (mode.durability.returnToDeck) {
      const disposed = disposeReturnToDeck(
        nextState,
        { kind: "possession", id: possessionId },
        owner.role,
      );
      nextState = disposed.state;
      events.push(...disposed.events);
    } else {
      const curBoard = requireBoard(nextState);
      const curPos = curBoard.possessions[possessionId];
      if (curPos !== undefined) {
        nextState = {
          ...nextState,
          board: {
            ...curBoard,
            possessions: {
              ...curBoard.possessions,
              [possessionId]: {
                ...curPos,
                zone: "removed",
                ownerOperativeId: null,
                declaredInContext: null,
              },
            },
          },
        };
      }
    }
  } else if (
    mode.durability.kind === "breakdown" &&
    mode.durability.rollCadence === "per_use"
  ) {
    const roll = rollDieRouted(nextState.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
    breakdownRoll = roll.value;
    nextState = { ...nextState, rng: roll.next };
    brokeDown = mode.durability.failOn.includes(roll.value);

    const rollEv = appendDomainEvent(nextState, "possession.breakdown_roll", owner.role, "public", {
      possessionId,
      modeId,
      roll: roll.value,
      brokeDown,
    });
    nextState = rollEv.state;
    events.push(rollEv.event);

    if (brokeDown) {
      if (mode.durability.returnToDeck) {
        const disposed = disposeReturnToDeck(
          nextState,
          { kind: "possession", id: possessionId },
          owner.role,
        );
        nextState = disposed.state;
        events.push(...disposed.events);
      }
    }
  }

  return {
    state: nextState,
    sideEffects: executed.sideEffects,
    events,
    brokeDown,
    breakdownRoll,
  };
}

/**
 * Rolls `per_combat` breakdown checks at the end of a combat for declared possessions (RUL-16).
 */
export function rollPerCombatBreakdowns(
  state: GameState,
  declaredPossessionIds: readonly PossessionId[],
  context: RuleContext,
): { readonly state: GameState; readonly events: readonly DomainEvent[] } {
  let nextState = state;
  const events: DomainEvent[] = [];

  for (const posId of declaredPossessionIds) {
    const curBoard = requireBoard(nextState);
    const pos = curBoard.possessions[posId];
    if (pos === undefined || pos.zone !== "owned" || pos.ownerOperativeId === null) continue;
    const def = findPossessionDef(context.campaign, posId);
    if (def === undefined) continue;
    const combatBreakdownMode = def.modes.find(
      (m) =>
        m.trigger === "on_character_combat" &&
        m.durability.kind === "breakdown" &&
        m.durability.rollCadence === "per_combat",
    );
    if (combatBreakdownMode === undefined || combatBreakdownMode.durability.kind !== "breakdown") {
      continue;
    }

    const owner = curBoard.operatives[pos.ownerOperativeId];
    const roll = rollDieRouted(nextState.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
    nextState = { ...nextState, rng: roll.next };
    const brokeDown = combatBreakdownMode.durability.failOn.includes(roll.value);
    const ev = appendDomainEvent(
      nextState,
      "possession.breakdown_roll",
      owner?.role ?? null,
      "public",
      {
        possessionId: posId,
        modeId: combatBreakdownMode.id,
        roll: roll.value,
        brokeDown,
        cadence: "per_combat",
      },
    );
    nextState = ev.state;
    events.push(ev.event);

    if (brokeDown && combatBreakdownMode.durability.returnToDeck) {
      const disposed = disposeReturnToDeck(
        nextState,
        { kind: "possession", id: posId },
        owner?.role ?? null,
      );
      nextState = disposed.state;
      events.push(...disposed.events);
    }
  }

  return { state: nextState, events };
}

/**
 * Resets per-phase usage counters and clears expired `declaredInContext` tags at phase boundaries.
 */
export function resetPossessionPhaseCounters(state: GameState): GameState {
  const board = requireBoard(state);
  const nextPoss = { ...board.possessions };
  let changed = false;
  for (const pos of Object.values(board.possessions)) {
    if (Object.keys(pos.usedThisPhaseCount).length > 0 || pos.declaredInContext !== null) {
      nextPoss[pos.id] = {
        ...pos,
        usedThisPhaseCount: {},
        declaredInContext: null,
      };
      changed = true;
    }
  }
  if (!changed) return state;
  return {
    ...state,
    board: {
      ...board,
      possessions: nextPoss,
    },
  };
}
