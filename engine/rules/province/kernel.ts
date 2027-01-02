import type { DecisionKind } from "../../core/decisions.js";
import { handleProvinceSetupStageFrame } from "./setup-frame.js";
import { handleProvinceTurnEconomyFrame } from "./economy.js";
import { handleProvinceDriftRecoveryFrame, handleProvinceOffmapEntryFrame, handleProvinceInterplanetaryMoveFrame } from "./hyperjump.js";
import { handleProvinceOrbitalInterceptFrame, handleProvinceSpaceCombatFrame } from "./space-combat.js";
import { handleProvinceTransitInterruptFrame } from "./orbital-detection.js";
import { handleProvinceLandingBlockadeFrame } from "./landings.js";
import { composeRulesKernel } from "../compose.js";
import type { DomainModule, FrameHandler, RuleContext, RulesKernel } from "../contracts.js";
import { createIntentKernel } from "../legal/index.js";
import { ws3bDomainModule } from "../missions/module.js";
import { ws3aDomainModule } from "../politics/module.js";
import { checkImmediateProvinceVictory, handleProvinceControlCheckpointFrame, provincePhaseDriver, provinceVictoryData } from "./phase-driver.js";
import { handleProvinceRepairWindowFrame, handleProvinceSovereignGrantFrame } from "./sovereigns-and-repair.js";
import type { ProvinceBoard } from "./types.js";
import { handleProvinceDominoCascadeFrame } from "./domino.js";
import { handleProvinceHqTransitFrame, latchProvinceCourierInterruption, resolveProvinceHqOrigin } from "../hq/relocatable.js";

// A single decision window owns the alternative actions at a movement boundary.
function movementHub<K extends "province_interplanetary_move" | "province_landing_blockade">(
  handler: FrameHandler<K>,
): FrameHandler<K> {
  return (state, frame, services, input) => {
    const result = handler(state, frame, services, input);
    const { step } = result;
    if (step.kind === "complete" && step.result.kind === "province_interplanetary_move" &&
        (frame as { preMove?: boolean }).preMove === true) {
      const next = { kind: "province_interplanetary_move" as const, frameId: step.result.frameId, preMove: false };
      return { state: result.state, step: { kind: "continue", frame: next } };
    }
    if (step.kind !== "await" || step.decision.mode !== "single") return result;
    const { prompt } = step.decision;
    let availableKinds: DecisionKind[];
    switch (prompt.kind) {
      case "space.move":
        availableKinds = ["space.move", "space.hyperjump"];
        if (!("preMove" in step.frame) || step.frame.preMove !== false)
          availableKinds.push("space.loadTransport", "space.transferCharacters");
        break;
      case "space.loadTransport": availableKinds = ["space.loadTransport", "space.transferCharacters"]; break;
      case "ops.move": availableKinds = ["ops.move", "space.hyperjump"]; break;
      case "landing.surfaceMove": availableKinds = ["landing.surfaceMove", "space.unloadTransport"]; break;
      default: return result;
    }
    return { state: result.state, step: { ...step, decision: { mode: "single",
      prompt: { ...prompt, context: { ...prompt.context, availableKinds } } } } };
  };
}

const provinceModule: DomainModule = {
  id: "province",
  handlers: {
    province_setup_stage: (state, ...args) => state.board?.province
      ? handleProvinceSetupStageFrame(state, ...args) : { state, step: { kind: "fault", code: "UNREGISTERED_FRAME_HANDLER" } },
    province_turn_economy: handleProvinceTurnEconomyFrame,
    province_drift_recovery: handleProvinceDriftRecoveryFrame,
    province_offmap_entry: handleProvinceOffmapEntryFrame,
    province_interplanetary_move: movementHub(handleProvinceInterplanetaryMoveFrame),
    province_orbital_intercept: handleProvinceOrbitalInterceptFrame,
    province_transit_interrupt: handleProvinceTransitInterruptFrame,
    province_space_combat: handleProvinceSpaceCombatFrame,
    province_landing_blockade: movementHub(handleProvinceLandingBlockadeFrame),
    province_repair_window: handleProvinceRepairWindowFrame,
    province_sovereign_grant: handleProvinceSovereignGrantFrame,
    province_domino_cascade: handleProvinceDominoCascadeFrame,
    province_hq_transit: handleProvinceHqTransitFrame,
    province_control_checkpoint: handleProvinceControlCheckpointFrame,
  },
  profiles: {},
  modifiers: [],
  intentValidators: {},
};

export function composeProvinceKernel(context: RuleContext): RulesKernel {
  const kernel = composeRulesKernel(
    [{ ...ws3aDomainModule, phaseDriver: provincePhaseDriver }, ws3bDomainModule, provinceModule],
    context,
    createIntentKernel(),
    { tier: "province" },
  );
  return {
    ...kernel,
    // Observe intermediate moves and casualties even when a parent frame resumes immediately.
    handlers: Object.fromEntries(Object.entries(kernel.handlers).map(([kind, handler]) => {
      const observed: FrameHandler = (initial, frame, services, input) => {
        const result = (handler as FrameHandler)(initial, frame, services, input);
        const { step } = result;
        let state = result.state;
        if (step.kind === "fault" || !state.board?.province) return result;
        // Combat is confirmed when losses are frozen. Check survival separately at segment end.
        if (step.kind === "push" && step.parent.kind === "military_combat" &&
            step.child.kind === "loss_allocation" && step.parent.currentEnvironId)
          state = resolveProvinceHqOrigin(state, step.parent.currentEnvironId, true, false);
        // The shared spawn frame updates the surface planet. Keep its Province record in sync.
        if (frame.kind === "rebellion_spawn" && input.kind === "enter") {
          const board = state.board as ProvinceBoard;
          const { planetId } = frame;
          const planets = { ...board.province.planets, [planetId]: {
            ...board.province.planets[planetId]!, ...board.planets[planetId]!,
          } };
          const updated: ProvinceBoard = { ...board, province: { ...board.province, planets } };
          state = { ...state, board: updated };
        }
        state = latchProvinceCourierInterruption(state);
        if (step.kind !== "terminal") {
          const immediate = checkImmediateProvinceVictory(state, context);
          if (immediate) return immediate;
        }
        return { ...result, state };
      };
      return [kind, observed];
    })) as typeof kernel.handlers,
    evaluateProvinceVictory(state) {
      return provinceVictoryData(state, context)?.summary ?? null;
    },
  };
}
