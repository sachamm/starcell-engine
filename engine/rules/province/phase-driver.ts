import type { PhaseDriver } from "../contracts.js";

// Fail closed until Province phase transitions are implemented.
export const provincePhaseDriver: PhaseDriver = {
  advance(state) {
    return { state, step: { kind: "fault", code: "UNREGISTERED_FRAME_HANDLER" } };
  },
};
