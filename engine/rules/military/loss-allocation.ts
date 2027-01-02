import type { DecisionPrompt, DecisionWindow } from "../../core/decisions.js";
import type { Role, UnitId } from "../../core/ids.js";
import type { GameState } from "../../core/state.js";
import { resolveEffectiveUnitTemplate } from "../../core/unit-resolve.js";
import type { FrameHandler } from "../contracts.js";
import {
  appendDomainEvent,
  eliminateUnitWithReveal,
  findUnitTemplate,
  getOnMapUnitsInEnviron,
  getUnitEnvironStrength,
  makePrompt,
  requireBoard,
} from "../politics/state-helpers.js";
import { pruneDanglingRevealGrants } from "../effects/helpers.js";
import { returnToProvincePool } from "../province/economy.js";
import type { ProvinceBoard, ProvinceEconomyState } from "../province/types.js";

function eliminateUnitWithPoolReturn(
  state: GameState,
  campaign: Parameters<typeof getUnitEnvironStrength>[1],
  unitId: UnitId,
  reason: string,
): GameState {
  const preBoard = requireBoard(state);
  const preUnit = preBoard.units[unitId];
  if (preUnit === undefined || preUnit.status === "eliminated") {
    return state;
  }
  const nextState = eliminateUnitWithReveal(state, campaign, unitId, reason);
  const postBoard = requireBoard(nextState);
  const economy = postBoard.province?.economy as Partial<ProvinceEconomyState> | undefined;
  const rawPool = economy?.poolRemainingByTemplate ?? economy?.unitPoolRemaining;
  if (postBoard.province === undefined || economy === undefined || rawPool === undefined) {
    return nextState;
  }
  const normalizedBoard = {
    ...postBoard,
    units: { ...postBoard.units, [unitId]: preUnit },
    province: {
      ...postBoard.province,
      economy: {
        ...economy,
        poolRemainingByTemplate: rawPool,
      },
    },
  } as ProvinceBoard;
  return pruneDanglingRevealGrants({
    ...nextState,
    board: returnToProvincePool(normalizedBoard, unitId, campaign),
  });
}

const CANONICAL_ROLES: readonly Role[] = ["insurgent", "hegemony"];

function getEffectiveLossUnitStrength(
  state: GameState,
  campaign: Parameters<typeof getUnitEnvironStrength>[1],
  unit: NonNullable<ReturnType<typeof requireBoard>["units"][UnitId]>,
): number {
  const board = requireBoard(state);
  if (board.province === undefined) {
    return getUnitEnvironStrength(unit, campaign);
  }
  const tpl = findUnitTemplate(campaign, unit.templateId);
  if (tpl === undefined) return 0;
  return resolveEffectiveUnitTemplate(tpl, "province").environCombat;
}

function isProvinceSpecialistAmbush(
  campaign: Parameters<typeof getUnitEnvironStrength>[1],
  templateId: string,
): boolean {
  const tpl = findUnitTemplate(campaign, templateId);
  if (tpl === undefined) return false;
  return resolveEffectiveUnitTemplate(tpl, "province").unitClass === "specialist_ambush";
}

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
  const isProvince = board.province !== undefined;
  const eligibleHasOrdinary =
    isProvince &&
    context === "military_combat" &&
    eligibleUnitIds.some((uid) => {
      const u = board.units[uid];
      return u !== undefined && !isProvinceSpecialistAmbush(campaign, u.templateId);
    });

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
    if (eligibleHasOrdinary && isProvinceSpecialistAmbush(campaign, unit.templateId)) {
      return {
        valid: false,
        reason: `Specialist ambush unit "${unitId}" cannot soak voluntary losses in a mixed stack.`,
      };
    }
    totalValue +=
      context === "stack_overflow" ? 1 : getEffectiveLossUnitStrength(state, campaign, unit);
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
            u !== undefined ? getEffectiveLossUnitStrength(nextState, services.context.campaign, u) : 1;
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
  const isProvince = requireBoard(state).province !== undefined;

  for (const role of CANONICAL_ROLES) {
    const chosen = selections[role] ?? [];
    for (const unitId of chosen) {
      nextState = eliminateUnitWithPoolReturn(
        nextState,
        services.context.campaign,
        unitId,
        frame.context,
      );
      eliminatedByRole[role].push(unitId);
    }

    // Province Seg 6: same-transaction auto-elimination of co-located specialist_ambush
    // when all ordinary friendly units are wiped out, BEFORE post-elimination squad check.
    if (isProvince && frame.context === "military_combat") {
      const preBoard = requireBoard(state);
      const hadOrdinary = frame.eligibleUnitSnapshot[role].some((uid) => {
        const u = preBoard.units[uid];
        return u !== undefined && !isProvinceSpecialistAmbush(services.context.campaign, u.templateId);
      });
      if (hadOrdinary) {
        const postBoard = requireBoard(nextState);
        const remainingOnMap = getOnMapUnitsInEnviron(postBoard, frame.environId, role);
        const remainingOrdinary = remainingOnMap.filter((u) => {
          const tpl = findUnitTemplate(services.context.campaign, u.templateId);
          if (tpl === undefined) return false;
          const eff = resolveEffectiveUnitTemplate(tpl, "province");
          return eff.unitClass !== "specialist_ambush" && eff.environCombat > 0;
        });
        if (remainingOrdinary.length === 0) {
          for (const rem of remainingOnMap) {
            if (isProvinceSpecialistAmbush(services.context.campaign, rem.templateId)) {
              nextState = eliminateUnitWithPoolReturn(
                nextState,
                services.context.campaign,
                rem.id,
                "specialist_ambush_auto_elimination",
              );
              eliminatedByRole[role].push(rem.id);
            }
          }
        }
      }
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
