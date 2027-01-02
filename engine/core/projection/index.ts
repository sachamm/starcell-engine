import type { UnitTemplateDef } from "../campaign.js";
import { canonicalStringify } from "../canonical.js";
import type { RulesetConfig } from "../config.js";
import type { RevealGrant } from "../events.js";
import type { PromptId, Role, UnitTemplateId } from "../ids.js";
import type { GameState, StarSystemBoardState } from "../state.js";
import type { UndoStatus } from "../undo.js";
import {
  computeActualController,
  evaluatePlanetActualController,
  projectPlanets,
} from "./board.js";
import { projectDeckSummary } from "./deck.js";
import {
  ALLOWED_BOARD_PATCH_KINDS,
  ALLOWED_LAST_KNOWN_FACT_KEYS,
  ALLOWED_PROCEDURE_ROOTS,
  countVisibleEventsForRole,
  extractProcedureRoot,
  hasTokenBoundaryMatch,
  materializeBeatsForRole,
  materializeSingleEventForRole,
  projectEventsForRole,
  projectLastKnownForRole,
  recordLastKnownSnapshot,
  validateInitialLastKnownSnapshot,
  validateLastKnownDisclosedFact,
  type EventProjectionOptions,
  type InitialLastKnownValidationOptions,
} from "./events.js";
import {
  collectConcealedEnemyUnitIds,
  expireRevealGrants,
  hasActiveRevealGrant,
  isRevealGrantExpired,
  isUnitVisibleToViewer,
  projectEnvironMilitary,
  type ExpireRevealGrantsOptions,
  type RevealExpiryTrigger,
  type RevealGrantActiveOptions,
} from "./military.js";
import { projectEnvironMissionGroups } from "./missions.js";
import { projectEnvironOperatives } from "./operatives.js";
import { projectPromptContext, projectPrompts, type PromptProjectionOptions } from "./prompts.js";
import type { ProvinceProjectionInput } from "./province.js";
import type { ObservedState, ObservedTerminalOutcome } from "./types.js";

export interface ProjectionOptions {
  readonly aliasFn?: import("./military.js").AliasFn;
  readonly arrivalCatalog?: PromptProjectionOptions["arrivalCatalog"];
  readonly ruleset?: RulesetConfig;
  readonly unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>;
  readonly barrierCommittedRoles?: ReadonlySet<Role>;
  readonly seatPromptToken?: PromptId;
  readonly undoStatus?: UndoStatus;
  readonly initialBoard?: StarSystemBoardState;
  readonly initialRevealGrants?: readonly RevealGrant[];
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
  const province = state.board?.province as ProvinceProjectionInput | undefined;
  const hideLiveHq = viewerRole === "hegemony" && province?.hq?.mode === "relocatable_extension";
  const secretBase = hideLiveHq ? { ...state.secretBase, revealed: false } : state.secretBase;
  const canSeeSecretBase = viewerRole === "insurgent" || secretBase.revealed;
  const promptOpts: PromptProjectionOptions = {
    ...(options.arrivalCatalog ? { arrivalCatalog: options.arrivalCatalog } : {}),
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
  const lastKnown = projectLastKnownForRole(
    state.lastKnownByRole?.[viewerRole],
    viewerRole,
    eventCursor,
    state.turn,
    state.board,
    secretBase,
    options.unitTemplatesById,
    state.revealGrants,
    options.ruleset?.variantFlags.keepMobileRevealed,
    options.ruleset?.visibility.possessionCountsVisible,
    state.revision === 0,
    options.initialBoard,
    options.initialRevealGrants,
  );

  let eliminatedOperativeCountsByRole: Readonly<Record<Role, number>> | undefined;
  if (state.board !== undefined) {
    let insurgentEliminated = 0;
    let hegemonyEliminated = 0;
    for (const op of Object.values(state.board.operatives)) {
      if (op.lane === "eliminated") {
        if (op.role === "insurgent") {
          insurgentEliminated += 1;
        } else {
          hegemonyEliminated += 1;
        }
      }
    }
    eliminatedOperativeCountsByRole = {
      insurgent: insurgentEliminated,
      hegemony: hegemonyEliminated,
    };
  }

  const planets =
    state.board !== undefined
      ? projectPlanets(state.board, viewerRole, {
          ...(province && options.aliasFn && { aliasFn: options.aliasFn }),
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
          currentTurn: state.turn,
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
          ...(state.board.province && provinceOutcome(state.board.outcome)),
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
    secretBaseRevealed: secretBase.revealed,
    // Dropped from live Phase 1 observations so opponent private commands never leak via count.
    actionCount: 0,
    ...(turnContext !== undefined ? { turnContext } : {}),
    ...(planets !== undefined ? { planets } : {}),
    ...(eliminatedOperativeCountsByRole !== undefined
      ? { eliminatedOperativeCountsByRole }
      : {}),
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
  ALLOWED_BOARD_PATCH_KINDS,
  ALLOWED_LAST_KNOWN_FACT_KEYS,
  ALLOWED_PROCEDURE_ROOTS,
  collectConcealedEnemyUnitIds,
  computeActualController,
  countVisibleEventsForRole,
  evaluatePlanetActualController,
  expireRevealGrants,
  extractProcedureRoot,
  hasActiveRevealGrant,
  hasTokenBoundaryMatch,
  isRevealGrantExpired,
  isUnitVisibleToViewer,
  materializeBeatsForRole,
  materializeSingleEventForRole,
  projectDeckSummary,
  projectEnvironMilitary,
  projectEnvironMissionGroups,
  projectEnvironOperatives,
  projectEventsForRole,
  projectLastKnownForRole,
  projectPlanets,
  projectPromptContext,
  projectPrompts,
  recordLastKnownSnapshot,
  validateInitialLastKnownSnapshot,
  validateLastKnownDisclosedFact,
  type EventProjectionOptions,
  type ExpireRevealGrantsOptions,
  type InitialLastKnownValidationOptions,
  type PromptProjectionOptions,
  type RevealExpiryTrigger,
  type RevealGrantActiveOptions,
};
export * from "./types.js";
export { projectProvinceSlice } from "./province.js";

function provinceOutcome(outcome: NonNullable<StarSystemBoardState["outcome"]>) {
  const { winningPredicateId, endedAtPhase, endedAtTurn, endedAtTurnSlot, endedAtActiveTurnRole,
    terminalCapturedCountsByRole, terminalScoreContributions } = outcome;
  return {
    ...(winningPredicateId !== undefined && { winningPredicateId }),
    ...(endedAtPhase !== undefined && { endedAtPhase }),
    ...(endedAtTurn !== undefined && { endedAtTurn }),
    ...(endedAtTurnSlot !== undefined && { endedAtTurnSlot }),
    ...(endedAtActiveTurnRole !== undefined && { endedAtActiveTurnRole }),
    ...(terminalCapturedCountsByRole && { terminalCapturedCountsByRole: { ...terminalCapturedCountsByRole } }),
    ...(terminalScoreContributions && { terminalScoreContributions: { ...terminalScoreContributions } }),
  };
}
