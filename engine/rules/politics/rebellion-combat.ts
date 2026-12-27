import type {
  MilitaryCombatFrame,
  RebellionCombatSequenceFrame,
} from "../../core/frames.js";
import type { EnvironId } from "../../core/ids.js";
import type { GameState } from "../../core/state.js";
import type { FrameHandler } from "../contracts.js";
import {
  allocateFrameId,
  getOnMapUnitsInEnviron,
  makePrompt,
  requireBoard,
} from "./state-helpers.js";

/**
 * Handles `RebellionCombatSequenceFrame` (SS-POL-08):
 * - Offers optional immediate Rebellion Military Combat in each Environ on `planetId`
 *   where new rebellion units were actually placed AND Hegemony military exists.
 * - Insurgent is always Attacker, receives `+1` column right if no Insurgent leader,
 *   and may name a leader from an unresolved Mission Group (RUL-15).
 */
export const rebellionCombatSequenceFrameHandler: FrameHandler<"rebellion_combat_sequence"> = (
  state,
  frame,
  _services,
  input,
) => {
  const board = requireBoard(state);

  const remaining = frame.eligibleCombatEnvironIds.filter((envId) => {
    if (frame.completedEnvironIds.includes(envId)) return false;
    const ins = getOnMapUnitsInEnviron(board, envId, "insurgent");
    const heg = getOnMapUnitsInEnviron(board, envId, "hegemony");
    return ins.length > 0 && heg.length > 0;
  });

  if (input.kind === "enter" || input.kind === "child_complete") {
    return promptNextRebellionAttackOrComplete(state, frame, remaining);
  }

  if (input.kind === "action" && input.action.kind === "rebellion.attack") {
    const currentEnvId = remaining[0];
    if (currentEnvId === undefined) {
      return promptNextRebellionAttackOrComplete(state, frame, []);
    }
    const attack = input.action.payload["attack"] === true;
    const nextCompleted = [...frame.completedEnvironIds, currentEnvId];
    const updatedFrame: RebellionCombatSequenceFrame = {
      ...frame,
      completedEnvironIds: nextCompleted,
    };

    if (!attack) {
      return promptNextRebellionAttackOrComplete(
        state,
        updatedFrame,
        remaining.slice(1),
      );
    }

    const { frameId: combatId, allocators } = allocateFrameId(board, "reb_mil_combat");
    const combatFrame: MilitaryCombatFrame = {
      kind: "military_combat",
      frameId: combatId,
      phasingRole: "insurgent",
      remainingEnvironIds: [],
      currentEnvironId: currentEnvId,
      declarationStage: "name_leaders",
      attackerRole: "insurgent",
      attackerLeaderId: null,
      defenderLeaderId: null,
      revealGrantIds: [],
      frozenInputs: {
        isRebellionCombat: true,
        leaderStep: "attacker",
      },
      rolledLosses: null,
    };

    return {
      state: { ...state, board: { ...board, allocators } },
      step: { kind: "push", parent: updatedFrame, child: combatFrame },
    };
  }

  return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
};

function promptNextRebellionAttackOrComplete(
  state: GameState,
  frame: RebellionCombatSequenceFrame,
  remaining: readonly EnvironId[],
): {
  readonly state: GameState;
  readonly step: ReturnType<FrameHandler<"rebellion_combat_sequence">>["step"];
} {
  if (remaining.length === 0) {
    return {
      state,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "rebellion_combat_sequence",
          status: "completed",
          payload: {
            planetId: frame.planetId,
            completedEnvironIds: frame.completedEnvironIds,
          },
        },
      },
    };
  }

  const nextEnvId = remaining[0]!;
  const prompted = makePrompt(state, "insurgent", "rebellion.attack", {
    planetId: frame.planetId,
    environId: nextEnvId,
    noLeaderRightShift: 1,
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
