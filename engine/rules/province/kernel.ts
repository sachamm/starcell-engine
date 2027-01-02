import { TIER2_FRAME_KINDS, type Tier2FrameKind } from "../../core/frames.js";
import { composeRulesKernel } from "../compose.js";
import type { DomainModule, FrameHandler, RuleContext, RulesKernel } from "../contracts.js";
import { createIntentKernel } from "../legal/index.js";
import { ws3bDomainModule } from "../missions/module.js";
import { ws3aDomainModule } from "../politics/module.js";
import { provincePhaseDriver } from "./phase-driver.js";

const pendingHandler: FrameHandler<Tier2FrameKind> = (state) => ({
  state,
  step: { kind: "fault", code: "UNREGISTERED_FRAME_HANDLER" },
});

const provinceModule: DomainModule = {
  id: "province",
  handlers: Object.fromEntries(TIER2_FRAME_KINDS.map((kind) => [kind, pendingHandler])),
  profiles: {},
  modifiers: [],
  intentValidators: {},
};

export function composeProvinceKernel(context: RuleContext): RulesKernel {
  return composeRulesKernel(
    [{ ...ws3aDomainModule, phaseDriver: provincePhaseDriver }, ws3bDomainModule, provinceModule],
    context,
    createIntentKernel(),
    { tier: "province" },
  );
}
