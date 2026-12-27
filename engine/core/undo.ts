export type UndoBarrierReason =
  | "no_reversible_checkpoint"
  | "rng_consumed"
  | "card_accessed"
  | "opponent_disclosure"
  | "opponent_or_ai_acted"
  | "simultaneous_commitment"
  | "terminal_outcome"
  | "irreversible_effect"
  | "remote_session";

export interface UndoStatus {
  readonly available: boolean;
  readonly checkpointRevision: number | null;
  readonly blockedReason: UndoBarrierReason | null;
}
