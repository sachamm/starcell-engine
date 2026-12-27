import type { GameState, ObservedState, Role } from "./types.js";

/**
 * Projects authoritative GameState into a strict role-specific view.
 * Guarantees neither a client UI nor an AI agent can inspect hidden opponent data
 * or internal host RNG state.
 */
export function projectStateForSide(state: GameState, viewerRole: Role): ObservedState {
  const canSeeSecretBase = viewerRole === "insurgent" || state.secretBase.revealed;

  return {
    viewerRole,
    campaignId: state.campaignId,
    scenarioId: state.scenarioId,
    revision: state.revision,
    turn: state.turn,
    phase: state.phase,
    pendingDecisions: state.pendingDecisions.map((decision) => ({ ...decision })),
    knownSecretBaseLocationId: canSeeSecretBase ? state.secretBase.locationId : null,
    secretBaseRevealed: state.secretBase.revealed,
    actionCount: state.actionLog.length,
  };
}
