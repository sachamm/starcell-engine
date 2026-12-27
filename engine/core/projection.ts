import type { GameState, ObservedState, PendingDecision, Role } from "./types.js";

/**
 * Projects authoritative GameState into a strict role-specific view.
 * Guarantees neither a client UI nor an AI agent can inspect hidden opponent data,
 * opponent prompt details, or internal host RNG state.
 */
export function projectStateForSide(state: GameState, viewerRole: Role): ObservedState {
  const canSeeSecretBase = viewerRole === "insurgent" || state.secretBase.revealed;

  const pendingDecisions: PendingDecision[] = state.pendingDecisions.map((decision) => {
    if (decision.role === viewerRole) {
      return { ...decision };
    }
    return {
      role: decision.role,
      kind: "hidden",
      promptId: "redacted",
    };
  });

  return {
    viewerRole,
    campaignId: state.campaignId,
    scenarioId: state.scenarioId,
    revision: state.revision,
    turn: state.turn,
    phase: state.phase,
    pendingDecisions,
    knownSecretBaseLocationId: canSeeSecretBase ? state.secretBase.locationId : null,
    secretBaseRevealed: state.secretBase.revealed,
    actionCount: state.actionLog.length,
  };
}
