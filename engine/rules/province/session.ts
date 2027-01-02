import type { ProvinceStateSlice } from "../../core/state.js";
import type { RuleContext, RulesKernel } from "../contracts.js";
import { createInitialProvinceClock } from "./fsm.js";
import { composeProvinceKernel } from "./kernel.js";

export interface ProvinceSession {
  readonly kernel: RulesKernel;
  readonly province: ProvinceStateSlice;
}

export function createProvinceSession(context: RuleContext): ProvinceSession {
  return {
    kernel: composeProvinceKernel(context),
    province: { clock: createInitialProvinceClock() },
  };
}
