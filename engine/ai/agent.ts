import type { ActionPayload, ObservedState, Role } from "../core/types.js";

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
