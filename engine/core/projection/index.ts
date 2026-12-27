import type { UnitTemplateDef } from "../campaign.js";
import { canonicalStringify, deepCloneJson } from "../canonical.js";
import type { RulesetConfig } from "../config.js";
import type { PromptId, Role, UnitTemplateId } from "../ids.js";
import type { GameState } from "../state.js";
import type { UndoStatus } from "../undo.js";
import {
  computeActualController,
  evaluatePlanetActualController,
  projectPlanets,
} from "./board.js";
import { projectDeckSummary } from "./deck.js";
import {
  countVisibleEventsForRole,
  materializeBeatsForRole,
  materializeSingleEventForRole,
  projectEventsForRole,
  recordLastKnownSnapshot,
  type EventProjectionOptions,
} from "./events.js";
import {
  collectConcealedEnemyUnitIds,
  expireRevealGrants,
  hasActiveRevealGrant,
  isUnitVisibleToViewer,
  projectEnvironMilitary,
  type ExpireRevealGrantsOptions,
  type RevealExpiryTrigger,
} from "./military.js";
import { projectEnvironMissionGroups } from "./missions.js";
import { projectEnvironOperatives } from "./operatives.js";
import { projectPromptContext, projectPrompts, type PromptProjectionOptions } from "./prompts.js";
import type { ObservedState, ObservedTerminalOutcome } from "./types.js";

export interface ProjectionOptions {
  readonly ruleset?: RulesetConfig;
  readonly unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>;
  readonly barrierCommittedRoles?: ReadonlySet<Role>;
  readonly seatPromptToken?: PromptId;
  readonly undoStatus?: UndoStatus;
}

/**
 * Projects authoritative `GameState` into a strict role-specific `ObservedState`.
 *
 * Guarantees neither a client UI nor an AI agent can inspect:
 * - host RNG internals
 * - authoritative `GameState.revision` (in Phase 1 mode, `revision` carries `viewRevision`)
 * - unrevealed opponent military strengths, undeclared possessions, deck order, or hidden events
 * - opponent prompt kinds, promptIds, or simultaneous commitment timing
 */
export function projectStateForSide(
  state: GameState,
  viewerRole: Role,
  options: ProjectionOptions = {},
): ObservedState {
  const canSeeSecretBase = viewerRole === "insurgent" || state.secretBase.revealed;
  const promptOpts: PromptProjectionOptions = {
    ...(options.barrierCommittedRoles !== undefined
      ? { barrierCommittedRoles: options.barrierCommittedRoles }
      : {}),
    ...(options.seatPromptToken !== undefined
      ? { seatPromptToken: options.seatPromptToken }
      : {}),
  };
  const { pendingDecisions, visiblePrompts } = projectPrompts(state, viewerRole, promptOpts);

  const isPhase1 =
    state.board !== undefined ||
    state.viewRevisions !== undefined ||
    state.activeDecisionWindow !== undefined ||
    state.actionDeck !== undefined ||
    state.events !== undefined;

  if (!isPhase1) {
    // Phase 0 compatibility shape for baseline host/projection tests.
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

  const viewRevision = state.viewRevisions?.[viewerRole] ?? 0;
  const eventCursor = countVisibleEventsForRole(state.events, viewerRole);
  const lastKnownRaw = state.lastKnownByRole?.[viewerRole] ?? [];
  const lastKnown = deepCloneJson(lastKnownRaw);

  const planets =
    state.board !== undefined
      ? projectPlanets(state.board, viewerRole, {
          ...(options.ruleset !== undefined ? { ruleset: options.ruleset } : {}),
          ...(options.unitTemplatesById !== undefined
            ? { unitTemplatesById: options.unitTemplatesById }
            : {}),
          ...(options.ruleset !== undefined
            ? {
                keepMobileRevealed: options.ruleset.variantFlags.keepMobileRevealed,
                possessionCountsVisible: options.ruleset.visibility.possessionCountsVisible,
              }
            : {}),
          ...(state.revealGrants !== undefined ? { revealGrants: state.revealGrants } : {}),
        })
      : undefined;

  const turnContext =
    state.board !== undefined
      ? {
          turn: state.turn,
          turnLimit: state.board.turnLimit,
          activeTurnRole: state.activeTurnRole ?? "insurgent",
          phase: state.phase,
          intelObjective: {
            insurgent: state.board.intelObjective.insurgent,
            hegemony: state.board.intelObjective.hegemony,
          },
        }
      : undefined;

  const deckSummary =
    state.actionDeck !== undefined ? projectDeckSummary(state.actionDeck) : undefined;

  const terminalOutcome: ObservedTerminalOutcome | undefined =
    state.board?.outcome !== null && state.board?.outcome !== undefined
      ? {
          winner: state.board.outcome.winner,
          reason: state.board.outcome.reason,
          finalVp: {
            insurgent: state.board.outcome.insurgentVp,
            hegemony: -state.board.outcome.insurgentVp,
          },
        }
      : undefined;

  return {
    viewerRole,
    campaignId: state.campaignId,
    scenarioId: state.scenarioId,
    revision: viewRevision,
    viewRevision,
    turn: state.turn,
    phase: state.phase,
    pendingDecisions,
    visiblePrompts,
    knownSecretBaseLocationId: canSeeSecretBase ? state.secretBase.locationId : null,
    secretBaseRevealed: state.secretBase.revealed,
    // Dropped from live Phase 1 observations so opponent private commands never leak via count.
    actionCount: 0,
    ...(turnContext !== undefined ? { turnContext } : {}),
    ...(planets !== undefined ? { planets } : {}),
    ...(deckSummary !== undefined ? { deckSummary } : {}),
    lastKnown,
    ...(options.undoStatus !== undefined ? { undoStatus: { ...options.undoStatus } } : {}),
    eventCursor,
    ...(terminalOutcome !== undefined ? { terminalOutcome } : {}),
  };
}

/**
 * Computes a canonical serialized signature of a seat's observable state, excluding
 * `revision` and `viewRevision`. Used by the host to increment `viewRevisions[role]`
 * if and only if that seat's observable projection actually changed.
 */
export function computeCanonicalViewSignature(observed: ObservedState): string {
  const { revision: _r, viewRevision: _vr, ...withoutRevisions } = observed;
  return canonicalStringify(withoutRevisions);
}

export {
  collectConcealedEnemyUnitIds,
  computeActualController,
  countVisibleEventsForRole,
  evaluatePlanetActualController,
  expireRevealGrants,
  hasActiveRevealGrant,
  isUnitVisibleToViewer,
  materializeBeatsForRole,
  materializeSingleEventForRole,
  projectDeckSummary,
  projectEnvironMilitary,
  projectEnvironMissionGroups,
  projectEnvironOperatives,
  projectEventsForRole,
  projectPlanets,
  projectPromptContext,
  projectPrompts,
  recordLastKnownSnapshot,
  type EventProjectionOptions,
  type ExpireRevealGrantsOptions,
  type PromptProjectionOptions,
  type RevealExpiryTrigger,
};
export * from "./types.js";
