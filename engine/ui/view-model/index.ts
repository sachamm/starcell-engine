import type { DecisionKind, ObservedState, Role } from "../../core/client.js";
import type { PreviewKind } from "../../rules/queries/types.js";
import { getDecisionPresentation } from "./decision-presentation.js";

/**
 * Pure simulation-isolated UI view-model barrel (WS-5).
 * Compiles under both `tsconfig.sim.json` (zero DOM/Node/Preact globals)
 * and `engine/ui/tsconfig.json`.
 */

export interface SeatSummaryViewModel {
  readonly viewerRole: Role;
  readonly turn: number;
  readonly phase: string;
  readonly activePromptKinds: readonly DecisionKind[];
  readonly previewKinds: readonly PreviewKind[];
}

export function buildSeatSummaryViewModel(observed: ObservedState): SeatSummaryViewModel {
  const activePromptKinds = (observed.visiblePrompts ?? []).map((p) => p.kind);
  const previewSet = new Set<PreviewKind>();
  for (const kind of activePromptKinds) {
    for (const preview of getDecisionPresentation(kind).previews) {
      previewSet.add(preview);
    }
  }
  return {
    viewerRole: observed.viewerRole,
    turn: observed.turn,
    phase: observed.phase,
    activePromptKinds,
    previewKinds: [...previewSet],
  };
}

export * from "./decision-presentation.js";
export * from "./list-view.js";
export * from "./live-decision.js";
export * from "./odds-card.js";
export * from "./playback.js";
export * from "./public-belief-overlay.js";
export * from "./rules-glossary.js";
export * from "./save-slots.js";
export * from "./solo-controller.js";
export * from "./theme-runtime.js";
export * from "./tutorial.js";
