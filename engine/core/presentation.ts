import type { EntityId, Role } from "./ids.js";

export type PublicReason =
  | "concealed_enemy_units"
  | "unrevealed_target_state"
  | "incomplete_draft"
  | "not_applicable";

export type Preview<T> =
  | { readonly kind: "exact"; readonly value: T }
  | { readonly kind: "bounded"; readonly lower: T; readonly upper: T }
  | { readonly kind: "unknown"; readonly reason: PublicReason };

export interface BoardPatch {
  readonly kind: string;
  readonly entityIds: readonly EntityId[];
  readonly detail: Readonly<Record<string, unknown>>;
}

/**
 * Role-filtered step-by-step playback beat delivered via SeatClient<R>.subscribe.
 * Causal references point only to viewer-local event sequences or a public procedure root.
 */
export interface PresentationBeat {
  readonly beatId: string;
  readonly seq: number;
  readonly kind: string;
  readonly actorRole: Role | null;
  readonly causalParentSeq: number | null;
  readonly procedureRoot: string | null;
  readonly summary: string;
  readonly detail: Readonly<Record<string, unknown>>;
  readonly patches: readonly BoardPatch[];
}
