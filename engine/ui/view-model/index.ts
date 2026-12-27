import type { DecisionKind, ObservedState, Role } from "../../core/client.js";
import type { PreviewKind } from "../../rules/queries/types.js";

/**
 * Pure simulation-isolated UI view-model placeholder (WS-0B contract hook;
 * full Star System view-model and decision-presentation matrix owned by WS-5).
 * Compiles under both `tsconfig.sim.json` (zero DOM/Node globals) and `engine/ui/tsconfig.json`.
 */

export interface SeatSummaryViewModel {
  readonly viewerRole: Role;
  readonly turn: number;
  readonly phase: string;
  readonly activePromptKinds: readonly DecisionKind[];
  readonly previewKinds: readonly PreviewKind[];
}

export function buildSeatSummaryViewModel(observed: ObservedState): SeatSummaryViewModel {
  return {
    viewerRole: observed.viewerRole,
    turn: observed.turn,
    phase: observed.phase,
    activePromptKinds: (observed.visiblePrompts ?? []).map((p) => p.kind),
    previewKinds: [],
  };
}
