import type { ActionPayload } from "../core/actions.js";
import type { ObservedState, Role } from "../core/client.js";

/**
 * Dual-side AI contract.
 * Intentionally accepts ONLY ObservedState (never raw GameState) so AI planners
 * cannot peek at unrevealed opponent secrets.
 */
export interface PlayerAgent {
  readonly id: string;
  readonly role: Role;
  chooseAction(
    observed: ObservedState,
    legalActions: readonly ActionPayload[],
  ): ActionPayload | Promise<ActionPayload>;
}
