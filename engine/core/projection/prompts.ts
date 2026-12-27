import { deepCloneJson } from "../canonical.js";
import type { DecisionWindow, PendingDecision, VisiblePrompt } from "../decisions.js";
import type { Role } from "../ids.js";
import type { GameState } from "../state.js";

export interface ProjectedPrompts {
  readonly pendingDecisions: PendingDecision[];
  readonly visiblePrompts: VisiblePrompt[];
}

/**
 * Projects `activeDecisionWindow` (or legacy `pendingDecisions`) for `viewerRole`.
 *
 * Simultaneous barrier non-interference guarantee (Gate C):
 * - When a simultaneous `DecisionWindow` is open, `viewerRole`'s own prompt disappears for
 *   `viewerRole` once `viewerRole` commits, while the opponent's entry remains masked as
 *   `{ role: opponent, kind: "hidden", promptId: "redacted" }` regardless of whether the
 *   opponent has committed yet.
 * - Consequently, a seat committing first NEVER alters the peer seat's `promptId`,
 *   `visiblePrompts`, `pendingDecisions`, or `ObservedState`.
 */
export function projectPrompts(
  state: GameState,
  viewerRole: Role,
  barrierCommittedRoles?: ReadonlySet<Role>,
): ProjectedPrompts {
  const window: DecisionWindow | null | undefined = state.activeDecisionWindow;

  if (window !== undefined && window !== null) {
    if (window.mode === "single") {
      if (window.prompt.role === viewerRole) {
        return {
          pendingDecisions: [
            {
              role: window.prompt.role,
              kind: window.prompt.kind,
              promptId: window.prompt.promptId,
            },
          ],
          visiblePrompts: [
            {
              promptId: window.prompt.promptId,
              role: window.prompt.role,
              kind: window.prompt.kind,
              context: deepCloneJson(window.prompt.context),
            },
          ],
        };
      }
      return {
        pendingDecisions: [
          {
            role: window.prompt.role,
            kind: "hidden",
            promptId: "redacted",
          },
        ],
        visiblePrompts: [],
      };
    }

    // Simultaneous barrier window
    const pendingDecisions: PendingDecision[] = [];
    const visiblePrompts: VisiblePrompt[] = [];

    for (const prompt of window.prompts) {
      if (prompt.role === viewerRole) {
        if (barrierCommittedRoles?.has(viewerRole) === true) {
          // Viewer has already committed; do not re-expose own prompt.
          continue;
        }
        pendingDecisions.push({
          role: prompt.role,
          kind: prompt.kind,
          promptId: prompt.promptId,
        });
        visiblePrompts.push({
          promptId: prompt.promptId,
          role: prompt.role,
          kind: prompt.kind,
          context: deepCloneJson(prompt.context),
        });
      } else {
        // Always keep opponent masked while barrier is open so peer commitment timing never leaks.
        pendingDecisions.push({
          role: prompt.role,
          kind: "hidden",
          promptId: "redacted",
        });
      }
    }

    return { pendingDecisions, visiblePrompts };
  }

  // Legacy Phase 0 fallback (no activeDecisionWindow)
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
    pendingDecisions,
    visiblePrompts: [],
  };
}
