import type { GameState } from "../../core/state.js";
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
import { provincePhaseDriver, provinceVictoryData } from "./phase-driver.js";

const pendingHandler = (state: GameState) => ({
  state,
  step: { kind: "fault", code: "UNREGISTERED_FRAME_HANDLER" },
} as const);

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
      ? handleProvinceSetupStageFrame(state, ...args) : pendingHandler(state),
    province_turn_economy: handleProvinceTurnEconomyFrame,
    province_drift_recovery: handleProvinceDriftRecoveryFrame,
    province_offmap_entry: handleProvinceOffmapEntryFrame,
    province_interplanetary_move: movementHub(handleProvinceInterplanetaryMoveFrame),
    province_orbital_intercept: handleProvinceOrbitalInterceptFrame,
    province_transit_interrupt: handleProvinceTransitInterruptFrame,
    province_space_combat: handleProvinceSpaceCombatFrame,
    province_landing_blockade: movementHub(handleProvinceLandingBlockadeFrame),
    province_repair_window: pendingHandler,
    province_sovereign_grant: pendingHandler,
    province_domino_cascade: pendingHandler,
    province_hq_transit: pendingHandler,
    province_control_checkpoint: pendingHandler,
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
    evaluateProvinceVictory(state) {
      return provinceVictoryData(state, context)?.summary ?? null;
    },
  };
}
