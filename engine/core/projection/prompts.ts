import { planOrbitalArrival } from "../arrival.js";
import type { PublicCatalog } from "../catalog.js";
import { compareOrdinal } from "../canonical.js";
import type { DecisionWindow, PendingDecision, VisiblePrompt } from "../decisions.js";
import type { PromptId, Role } from "../ids.js";
import type { GameState } from "../state.js";

import { projectPromptContext } from "./prompt-allowlist.js";
export { PROMPT_CONTEXT_ALLOWLIST, projectPromptContext } from "./prompt-allowlist.js";

export interface ProjectedPrompts {
  readonly pendingDecisions: PendingDecision[];
  readonly visiblePrompts: VisiblePrompt[];
}

export interface PromptProjectionOptions {
  readonly arrivalCatalog?: PublicCatalog;
  readonly barrierCommittedRoles?: ReadonlySet<Role>;
  readonly seatPromptToken?: PromptId;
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
 * - When `seatPromptToken` is supplied by the host, emits the seat-local opaque token
 *   rather than global internal `prompt_N` identifiers.
 */
const NON_PHASING_CHOOSER_PRIVATE_KEYS = new Set([
  "groupId",
  "missionCode",
  "memberIds",
  "accumulatedLetters",
  "isCamp",
  "remainingGroupIds",
  "choicePathOrdinal",
  "cardId",
  "eventId",
]);

export function projectPrompts(
  state: GameState,
  viewerRole: Role,
  barrierCommittedRolesOrOptions?: ReadonlySet<Role> | PromptProjectionOptions,
): ProjectedPrompts {
  const options: PromptProjectionOptions =
    barrierCommittedRolesOrOptions === undefined
      ? {}
      : "has" in barrierCommittedRolesOrOptions
        ? { barrierCommittedRoles: barrierCommittedRolesOrOptions }
        : barrierCommittedRolesOrOptions;
  const isProvince = state.board?.province !== undefined;
  const phasingRole = isProvince
    ? (state.board?.province?.clock?.activeRole ?? state.activeTurnRole)
    : state.activeTurnRole;
  function visibleFields(prompt: VisiblePrompt, context = prompt.context) {
    let projected = projectPromptContext(prompt.kind, context, {
      isProvince,
      viewerRole,
      promptRole: prompt.role,
      ...(phasingRole !== undefined ? { phasingRole, activeTurnRole: phasingRole } : {}),
    });
    if (isProvince) {
      if (
        phasingRole !== undefined &&
        viewerRole !== phasingRole &&
        (prompt.kind === "missions.chooseTarget" ||
          prompt.kind === "event.chooseOption" ||
          prompt.kind === "event.chooseForce")
      ) {
        const redacted: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(projected)) {
          if (!NON_PHASING_CHOOSER_PRIVATE_KEYS.has(k)) {
            redacted[k] = v;
          }
        }
        projected = redacted;
      } else if (prompt.kind === "opcombat.engage" && projected["source"] === "squad" && "attackerIds" in projected) {
        const { attackerIds: _omit, ...rest } = projected;
        projected = rest;
      }
    }
    return {
      context: projected,
      ...(isProvince && prompt.draftResumeKey !== undefined && { draftResumeKey: prompt.draftResumeKey }),
    };
  }
  const barrierCommittedRoles = options.barrierCommittedRoles;
  const seatPromptToken = options.seatPromptToken;

  const window: DecisionWindow | null | undefined = state.activeDecisionWindow;

  if (window !== undefined && window !== null) {
    if (window.mode === "single") {
      if (window.prompt.role === viewerRole) {
        const exposedPromptId = seatPromptToken ?? window.prompt.promptId;
        let context = window.prompt.context;
        // Derive the rest of the landing party only for the acting seat.
        // Keep historical command prompts and their replay hashes unchanged.
        if (window.prompt.kind === "ops.move" && state.turn === 1 && state.board &&
            context["hasInTransitOperatives"] === true && Array.isArray(context["memberIds"])) {
          const catalog = options.arrivalCatalog;
          const flight = catalog && planOrbitalArrival(state.board, viewerRole, catalog,
            catalog.ruleset.corrections.possessionClassification);
          const aboard = new Set(flight?.paxIds ?? context["memberIds"]);
          if (flight) {
            const { transportId, pilotId, ...other } = context;
            context = { ...other, memberIds: flight.paxIds,
              ...(flight.grounded.length ? { groundedTransportIds: flight.grounded } : {}),
              ...(flight.trId ? { transportId: flight.trId, pilotId: flight.pilotId } : {}) };
          }
          const remainingArrivals = Object.values(state.board.operatives)
            .filter(op => op.role === viewerRole && op.lane === "in_transit" &&
              !op.movedThisSegment && !aboard.has(op.id))
            .sort((a, b) =>
              isProvince
                ? (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0) || compareOrdinal(a.id, b.id)
                : compareOrdinal(a.id, b.id),
            )
            .map(op => ({ operativeId: op.id, lane: op.lane, transportId: op.transportId }));
          if (remainingArrivals.length) context = { ...context, remainingArrivals };
        }
        return {
          pendingDecisions: [
            {
              role: window.prompt.role,
              kind: window.prompt.kind,
              promptId: exposedPromptId,
            },
          ],
          visiblePrompts: [
            {
              promptId: exposedPromptId,
              role: window.prompt.role,
              kind: window.prompt.kind,
              ...visibleFields(window.prompt, context),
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
        const exposedPromptId = seatPromptToken ?? prompt.promptId;
        pendingDecisions.push({
          role: prompt.role,
          kind: prompt.kind,
          promptId: exposedPromptId,
        });
        visiblePrompts.push({
          promptId: exposedPromptId,
          role: prompt.role,
          kind: prompt.kind,
          ...visibleFields(prompt),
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

  // Phase 1 states must NEVER fall back to exposing raw internal pendingDecisions promptIds.
  if (state.board !== undefined) {
    return {
      pendingDecisions: [],
      visiblePrompts: [],
    };
  }

  // Legacy Phase 0 fallback (no activeDecisionWindow, no Phase 1 board)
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
