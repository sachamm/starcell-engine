import type { DecisionPrompt, DecisionWindow } from "../../core/decisions.js";
import type { Role, UnitId } from "../../core/ids.js";
import type { GameState } from "../../core/state.js";
import type { FrameHandler } from "../contracts.js";
import {
  appendDomainEvent,
  eliminateUnitWithReveal,
  getUnitEnvironStrength,
  makePrompt,
  requireBoard,
} from "../politics/state-helpers.js";

const CANONICAL_ROLES: readonly Role[] = ["insurgent", "hegemony"];

export function validateRoleSelection(
  state: GameState,
  campaign: Parameters<typeof getUnitEnvironStrength>[1],
  context: "military_combat" | "defense_fire" | "stack_overflow",
  eligibleUnitIds: readonly UnitId[],
  lossCeiling: number,
  maxFeasibleRemoval: number,
  selectedUnitIds: readonly UnitId[],
): { readonly valid: true } | { readonly valid: false; readonly reason: string } {
  const eligibleSet = new Set<UnitId>(eligibleUnitIds);
  const seen = new Set<UnitId>();
  let totalValue = 0;
  const board = requireBoard(state);

  for (const unitId of selectedUnitIds) {
    if (seen.has(unitId)) {
      return { valid: false, reason: `Duplicate unit "${unitId}" in loss allocation.` };
    }
    if (!eligibleSet.has(unitId)) {
      return { valid: false, reason: `Unit "${unitId}" is not eligible for loss allocation.` };
    }
    seen.add(unitId);
    const unit = board.units[unitId];
    if (unit === undefined || unit.status === "eliminated") {
      return { valid: false, reason: `Unit "${unitId}" is no longer active.` };
    }
    totalValue +=
      context === "stack_overflow" ? 1 : getUnitEnvironStrength(unit, campaign);
  }

  if (totalValue > lossCeiling) {
    return {
      valid: false,
      reason: `Selected loss total ${totalValue} exceeds loss ceiling ${lossCeiling}.`,
    };
  }
  if (totalValue !== maxFeasibleRemoval) {
    return {
      valid: false,
      reason: `Selected loss total ${totalValue} must equal maximum feasible removal ${maxFeasibleRemoval}.`,
    };
  }

  return { valid: true };
}

/**
 * Handles `LossAllocationFrame` across `military_combat` (RUL-21 private simultaneous
 * DecisionWindow), `defense_fire` (`loss.allocateTransit`), and `stack_overflow` (`stack.overflow`).
 * Enforces maximizing `sum(environStrength) <= lossCeiling` (never exceeding `lossCeiling`)
 * and emits `RUL-19` elimination reveals for concealed units.
 */
export const lossAllocationFrameHandler: FrameHandler<"loss_allocation"> = (
  state,
  frame,
  services,
  input,
) => {
  const rolesRequiringChoice = CANONICAL_ROLES.filter(
    (role) => frame.maxFeasibleRemoval[role] > 0 && frame.eligibleUnitSnapshot[role].length > 0,
  );

  if (input.kind === "enter") {
    if (rolesRequiringChoice.length === 0) {
      return {
        state,
        step: {
          kind: "complete",
          result: {
            frameId: frame.frameId,
            kind: "loss_allocation",
            status: "completed",
            payload: { eliminatedByRole: { insurgent: [], hegemony: [] } },
          },
        },
      };
    }

    const decisionKind =
      frame.context === "defense_fire"
        ? "loss.allocateTransit"
        : frame.context === "stack_overflow"
          ? "stack.overflow"
          : "loss.allocate";

    let nextState = state;
    const prompts: DecisionPrompt[] = [];
    const boardForPrompt = requireBoard(nextState);
    for (const role of rolesRequiringChoice) {
      const eligibleUnitStrengths: Record<UnitId, number> = {};
      for (const uid of frame.eligibleUnitSnapshot[role]) {
        if (frame.context === "stack_overflow") {
          eligibleUnitStrengths[uid] = 1;
        } else {
          const u = boardForPrompt.units[uid];
          eligibleUnitStrengths[uid] =
            u !== undefined ? getUnitEnvironStrength(u, services.context.campaign) : 1;
        }
      }
      const prompted = makePrompt(nextState, role, decisionKind, {
        context: frame.context,
        environId: frame.environId,
        eligibleUnitIds: frame.eligibleUnitSnapshot[role],
        eligibleUnitStrengths,
        lossCeiling: frame.lossCeiling[role],
        maxFeasibleRemoval: frame.maxFeasibleRemoval[role],
      });
      nextState = prompted.state;
      prompts.push(prompted.prompt);
    }

    const decision: DecisionWindow =
      prompts.length > 1
        ? {
            mode: "simultaneous",
            barrierId: `barrier_${frame.frameId}`,
            prompts,
          }
        : {
            mode: "single",
            prompt: prompts[0]!,
          };

    return {
      state: nextState,
      step: {
        kind: "await",
        frame,
        decision,
      },
    };
  }

  // Extract selections from either simultaneous barrier or single-role action
  const selections: Partial<Record<Role, readonly UnitId[]>> = {
    ...frame.simultaneousSelections,
  };

  if (input.kind === "simultaneous") {
    for (const role of rolesRequiringChoice) {
      const act = input.actions[role];
      const unitIds = (act.payload["unitIds"] as readonly UnitId[] | undefined) ?? [];
      const check = validateRoleSelection(
        state,
        services.context.campaign,
        frame.context,
        frame.eligibleUnitSnapshot[role],
        frame.lossCeiling[role],
        frame.maxFeasibleRemoval[role],
        unitIds,
      );
      if (!check.valid) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      selections[role] = unitIds;
    }
  } else if (input.kind === "action") {
    const role = input.role;
    const unitIds = (input.action.payload["unitIds"] as readonly UnitId[] | undefined) ?? [];
    const check = validateRoleSelection(
      state,
      services.context.campaign,
      frame.context,
      frame.eligibleUnitSnapshot[role],
      frame.lossCeiling[role],
      frame.maxFeasibleRemoval[role],
      unitIds,
    );
    if (!check.valid) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    selections[role] = unitIds;
  } else {
    return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
  }

  // Apply losses simultaneously in canonical role order (insurgent then hegemony)
  let nextState = state;
  const eliminatedByRole: Record<Role, UnitId[]> = { insurgent: [], hegemony: [] };

  for (const role of CANONICAL_ROLES) {
    const chosen = selections[role] ?? [];
    for (const unitId of chosen) {
      nextState = eliminateUnitWithReveal(
        nextState,
        services.context.campaign,
        unitId,
        frame.context,
      );
      eliminatedByRole[role].push(unitId);
    }
  }

  nextState = appendDomainEvent(nextState, {
    kind: "loss_allocation.applied",
    actorRole: null,
    visibility: "public",
    payload: {
      context: frame.context,
      environId: frame.environId,
      eliminatedByRole,
    },
  });

  return {
    state: nextState,
    step: {
      kind: "complete",
      result: {
        frameId: frame.frameId,
        kind: "loss_allocation",
        status: "completed",
        payload: { eliminatedByRole },
      },
    },
  };
};
