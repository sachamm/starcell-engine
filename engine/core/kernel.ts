import type { ActionEnvelope, ActionErrorCode } from "./actions.js";
import type { Role } from "./ids.js";
import type { ObservedState } from "./projection/types.js";

export type SubmitActionResult =
  | { readonly ok: true; readonly revision: number; readonly observed: ObservedState }
  | { readonly ok: false; readonly code: ActionErrorCode; readonly message: string };

/**
 * Transport-agnostic authoritative game host boundary.
 * Solo mode uses LocalGameHost; live and async PvP swap in a remote implementation.
 */
export interface GameHost {
  getObservedState(role: Role): ObservedState;
  submitAction(envelope: ActionEnvelope): SubmitActionResult;
}
