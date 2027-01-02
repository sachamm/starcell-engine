export type UndoBarrierReason =
  | "no_reversible_checkpoint"
  | "rng_consumed"
  | "card_accessed"
  | "opponent_disclosure"
  | "opponent_or_ai_acted"
  | "simultaneous_commitment"
  | "terminal_outcome"
  | "irreversible_effect"
  | "phase_boundary_barrier"
  | "remote_session";

export interface UndoStatus {
  readonly phaseRewindAvailable?: boolean;
  readonly phaseRewindTargetPhase?: string | null;
  readonly phaseRewindBlockedReason?: UndoBarrierReason | null;
  readonly available: boolean;
  readonly checkpointRevision: number | null;
  readonly blockedReason: UndoBarrierReason | null;
}
