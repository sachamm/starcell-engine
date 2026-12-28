import type { RulesKernel } from "../rules/contracts.js";
import type {
  ActionEnvelope,
  ActionErrorCode,
  GameAction,
  RecordedAction,
} from "./actions.js";
import { checkedIncrementSafeInt } from "./allocators.js";
import type { UnitTemplateDef } from "./campaign.js";
import { canonicalStringify, compareOrdinal, deepCloneJson } from "./canonical.js";
import type { PublicCatalog } from "./catalog.js";
import type {
  DecisionSubmission,
  OpaqueSaveBlob,
  RoleView,
  SeatClient,
  SeatResult,
  SessionStorageClient,
  ViewUpdate,
  ViewVersion,
} from "./client.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG, type RulesetConfig } from "./config.js";
import type { DecisionKind, DecisionWindow, PendingDecision, VisiblePrompt } from "./decisions.js";
import type { DomainEvent, EventLogEntry, RevealGrant } from "./events.js";
import type { CardId, EntityId, PromptId, Role, ScenarioId, UnitTemplateId } from "./ids.js";
import {
  checkStateInvariants,
  validateRevealGrants,
  type InvariantCheckOptions,
} from "./invariants.js";
import { LocalSeatClient, LocalSessionStorageClient } from "./local-client.js";
import {
  collectConcealedEnemyUnitIds,
  computeCanonicalViewSignature,
  countVisibleEventsForRole,
  materializeSingleEventForRole,
  projectPromptContext,
  projectStateForSide,
  type EventProjectionOptions,
  type ProjectionOptions,
} from "./projection/index.js";
import type { PresentationBeat } from "./presentation.js";
import type { ObservedState } from "./projection/types.js";
import type {
  AgentContinuationState,
  ReplayHeader,
  ReplayRecord,
} from "./replay-types.js";
import {
  computeCanonicalHash,
  computeStateHash,
  CURRENT_PROJECTION_POLICY_VERSION,
  deserializeSaveBlob,
  ReplayValidationError,
  serializeSaveBlob,
  validateRecordedAction,
  verifyReplay,
  type AuthoritativeSaveSnapshot,
  type LegacyEventVisibilityReconstructionContext,
  type LegacyEventVisibilityReconstructionResult,
  type ProjectedRoleHistorySnapshot,
  type ReplayHostDriver,
  type SaveValidationExpectations,
  type SeatPromptTokenSnapshot,
  type UndoCheckpointVerificationContext,
} from "./replay.js";
import { createRng, restoreRng, RNG_ALGORITHM, RNG_INITIALIZATION_VERSION } from "./rng.js";
import {
  CANONICAL_ROLE_ORDER,
  collectCanonicalBarrierActions,
  getCommittedRoles,
  hasRoleCommitted,
  isBarrierComplete,
  recordBarrierCommitment,
  runScheduler,
  type BarrierCommitments,
  type TransactionUndoFlags,
} from "./scheduler/index.js";
import type { GameState, StarSystemBoardState } from "./state.js";
import type { GameHost, SubmitActionResult } from "./kernel.js";
import type { UndoStatus } from "./undo.js";
import {
  applyUndoCheckpoint,
  createInitialUndoState,
  DEFAULT_UNDO_ALLOWLIST,
  evaluateUndoAfterCommand,
  getUndoStatusForSeat,
  type SerializedUndoState,
} from "./undo-runtime.js";

export type StateReducer = (state: GameState, envelope: ActionEnvelope) => GameState;

export type ActionLegalityValidator = (
  observed: ObservedState,
  envelope: ActionEnvelope,
) => { readonly valid: true } | { readonly valid: false };

export type TransactionStage =
  | "after_clone"
  | "after_scheduler"
  | "after_invariants"
  | "during_event_materialization"
  | "before_commit";

interface StagedProjectedHistory {
  readonly eventsByRole: Record<Role, EventLogEntry[]>;
  readonly beatsByRole: Record<Role, PresentationBeat[]>;
  readonly globalToLocalSeqByRole: Record<Role, Map<number, number>>;
  readonly eventVisibilityBySeq: Record<number, Record<Role, EntityId[]>>;
  projectedEventCount: number;
}

interface QueuedNotification {
  readonly role: Role;
  readonly update: ViewUpdate<Role>;
}

export interface CreateInitialStateOptions {
  readonly campaignId: string;
  readonly scenarioId: string;
  readonly seed: string | number;
  readonly initialPhase?: string;
  readonly initialPendingDecisions?: readonly PendingDecision[];
  readonly secretBaseLocationId?: string | null;
}

export interface LocalGameHostOptions {
  readonly reducer?: StateReducer;
  readonly validateAction?: ActionLegalityValidator;
  readonly kernel?: RulesKernel;
  readonly catalog?: PublicCatalog;
  readonly sessionMode?: "solo" | "pvp";
  readonly humanRole?: Role;
  readonly undoAllowlist?: ReadonlySet<DecisionKind>;
  readonly expectedDeckMultiset?: readonly CardId[];
  readonly replayHeader?: Partial<ReplayHeader>;
  readonly createGenesisState?: (seed: string, scenarioId: ScenarioId) => GameState;
  readonly onFaultTestHook?: (stage: TransactionStage, workingState: GameState) => void;
}

const STATIC_ERROR_MESSAGES: Record<ActionErrorCode, string> = {
  STALE_REVISION: "State revision does not match expected revision.",
  UNEXPECTED_ROLE: "No pending decision for role.",
  UNEXPECTED_PROMPT: "Prompt is not active for role.",
  INVALID_ACTION: "Action is not valid for the current prompt.",
  ENGINE_FAULT: "Action processing failed.",
};

function makeLegacyError(code: ActionErrorCode): SubmitActionResult {
  return {
    ok: false,
    code,
    message: STATIC_ERROR_MESSAGES[code],
  };
}

function makeSeatError<R extends Role>(code: ActionErrorCode): SeatResult<R> {
  return {
    ok: false,
    code,
    message: STATIC_ERROR_MESSAGES[code],
  };
}

export function createInitialGameState(options: CreateInitialStateOptions): GameState {
  return {
    campaignId: options.campaignId,
    scenarioId: options.scenarioId,
    revision: 0,
    turn: 1,
    phase: options.initialPhase ?? "setup",
    rng: createRng(options.seed),
    pendingDecisions: options.initialPendingDecisions
      ? options.initialPendingDecisions.map((d) => ({ ...d }))
      : [{ role: "insurgent", kind: "setup", promptId: "initial-setup" }],
    secretBase: {
      locationId: options.secretBaseLocationId ?? null,
      revealed: false,
    },
    actionLog: [],
  };
}

function defaultReducer(state: GameState, envelope: ActionEnvelope): GameState {
  const targetPromptId = envelope.action.promptId;

  let removed = false;
  const remaining = state.pendingDecisions.filter((d) => {
    if (!removed && d.role === envelope.role && d.promptId === targetPromptId) {
      removed = true;
      return false;
    }
    return true;
  });

  const recorded: RecordedAction = {
    revision: state.revision + 1,
    turn: state.turn,
    phase: state.phase,
    role: envelope.role,
    action: deepCloneJson(envelope.action),
  };

  return {
    ...state,
    revision: state.revision + 1,
    pendingDecisions: remaining,
    actionLog: [...state.actionLog, recorded],
  };
}

function buildPublicCatalogFromKernel(kernel: RulesKernel, scenarioId: string): PublicCatalog {
  const { campaign, ruleset } = kernel.context;
  const scenario = campaign.scenarios.find((s) => s.id === scenarioId);
  return {
    manifest: deepCloneJson(campaign.manifest),
    scenarioId,
    scenarioName: scenario?.name ?? scenarioId,
    turnLimit: scenario?.turnLimit ?? 6,
    ruleset: deepCloneJson(ruleset.config),
    systems: deepCloneJson(campaign.galaxy.systems),
    speciesProfiles: deepCloneJson(campaign.galaxy.speciesProfiles),
    creatures: deepCloneJson(campaign.galaxy.creatures),
    factions: deepCloneJson(campaign.factions.factions),
    characters: deepCloneJson(campaign.characters),
    units: deepCloneJson(campaign.units),
    missions: deepCloneJson(campaign.missions),
    possessions: deepCloneJson(campaign.possessions.possessions),
    transports: deepCloneJson(campaign.possessions.transports),
    victorySchedule: scenario?.victorySchedule
      ? deepCloneJson(scenario.victorySchedule)
      : {
          vpThreshold: 12,
          insurgentControlledPlanet: 9,
          rebellionPlanet: 6,
          unrestNonRebellionPlanet: 3,
          patrioticPlanet: -2,
          killedEnemyOperative: 1,
          killedFriendlyOperative: -1,
          capturedEnemyOperative: 2,
          capturedFriendlyOperative: -2,
          insurgentIntelObjective: 1,
          hegemonyIntelObjective: -1,
        },
  };
}

function buildFallbackCatalog(state: GameState): PublicCatalog {
  return {
    manifest: {
      schemaVersion: "0.1.0",
      id: state.campaignId,
      name: state.campaignId,
      version: "0.1.0",
      engineVersion: "^0.1.0",
      license: "MIT",
      defaultPlayerRole: "insurgent",
      playableRoles: ["insurgent", "hegemony"],
      paths: {
        galaxy: "data/galaxy",
        factions: "data/factions",
        characters: "data/characters",
        missions: "data/missions",
        events: "data/events",
        units: "data/units",
        scenarios: "data/scenarios",
      },
    },
    scenarioId: state.scenarioId,
    scenarioName: state.scenarioId,
    turnLimit: state.board?.turnLimit ?? 6,
    ruleset: DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    systems: [],
    speciesProfiles: [],
    creatures: [],
    factions: [],
    characters: [],
    units: [],
    missions: [],
    possessions: [],
    transports: [],
    victorySchedule: {
      vpThreshold: 12,
      insurgentControlledPlanet: 9,
      rebellionPlanet: 6,
      unrestNonRebellionPlanet: 3,
      patrioticPlanet: -2,
      killedEnemyOperative: 1,
      killedFriendlyOperative: -1,
      capturedEnemyOperative: 2,
      capturedFriendlyOperative: -2,
      insurgentIntelObjective: 1,
      hegemonyIntelObjective: -1,
    },
  };
}

function isPhase1State(state: GameState, hasKernel: boolean): boolean {
  return (
    hasKernel ||
    state.board !== undefined ||
    state.viewRevisions !== undefined ||
    state.activeDecisionWindow !== undefined
  );
}

/**
 * Authoritative in-memory GameHost for solo play (human vs. AI) and headless self-play.
 *
 * Preserves full Phase 0 `GameHost` compatibility (`submitAction`) while providing the
 * Phase 1 kernel-backed atomic transaction pipeline (`submitDecision`, `SeatClient<R>`,
 * simultaneous barriers, two-scope role viewRevisions, safe local undo, and replay/save).
 */
export class LocalGameHost implements GameHost, ReplayHostDriver {
  #state: GameState;
  readonly #reducer: StateReducer;
  readonly #validateAction: ActionLegalityValidator | undefined;
  readonly #kernel: RulesKernel | undefined;
  readonly #catalog: PublicCatalog;
  readonly #unitTemplatesById: ReadonlyMap<UnitTemplateId, UnitTemplateDef>;
  readonly #sessionMode: "solo" | "pvp";
  readonly #humanRole: Role;
  readonly #undoAllowlist: ReadonlySet<DecisionKind>;
  readonly #expectedDeckMultiset: readonly CardId[] | undefined;
  readonly #replayHeaderOverrides: Partial<ReplayHeader> | undefined;
  readonly #createGenesisState: ((seed: string, scenarioId: ScenarioId) => GameState) | undefined;
  readonly #onFaultTestHook:
    | ((stage: TransactionStage, workingState: GameState) => void)
    | undefined;

  #barrierCommitments: BarrierCommitments | null = null;
  #undoState: SerializedUndoState;
  #stateHashesByRevision: Record<number, string> = {};
  #promptTokens: {
    nextSeqByRole: Record<Role, number>;
    activeTokenByRole: Record<
      Role,
      { readonly internalPromptId: PromptId; readonly publicToken: PromptId } | null
    >;
  } = {
    nextSeqByRole: { insurgent: 0, hegemony: 0 },
    activeTokenByRole: { insurgent: null, hegemony: null },
  };
  #agentContinuation: Readonly<Record<string, unknown>> | undefined = undefined;
  #projectedEventsByRole: Record<Role, EventLogEntry[]> = {
    insurgent: [],
    hegemony: [],
  };
  #projectedBeatsByRole: Record<Role, PresentationBeat[]> = {
    insurgent: [],
    hegemony: [],
  };
  #globalToLocalSeqByRole: Record<Role, Map<number, number>> = {
    insurgent: new Map(),
    hegemony: new Map(),
  };
  #eventVisibilityBySeq: Record<number, Record<Role, EntityId[]>> = {};
  #projectedEventCount = 0;
  #initialGenesisState: GameState;
  #initialGenesisHash: string;
  #activeInitialBoard: StarSystemBoardState | undefined;
  #activeInitialRevealGrants: readonly RevealGrant[] | undefined;
  #sessionGeneration = 0;
  readonly #notificationQueue: QueuedNotification[] = [];
  #dispatchingNotifications = false;
  readonly #listenersByRole: Record<Role, Set<(update: ViewUpdate<Role>) => void>> = {
    insurgent: new Set(),
    hegemony: new Set(),
  };

  constructor(
    initialState: GameState,
    reducerOrOptions: StateReducer | LocalGameHostOptions = defaultReducer,
  ) {
    const clonedInitial = deepCloneJson(initialState);

    if (typeof reducerOrOptions === "function") {
      this.#reducer = reducerOrOptions;
      this.#validateAction = undefined;
      this.#kernel = undefined;
      this.#sessionMode = "solo";
      this.#humanRole = "insurgent";
      this.#undoAllowlist = DEFAULT_UNDO_ALLOWLIST;
      this.#expectedDeckMultiset = undefined;
      this.#replayHeaderOverrides = undefined;
      this.#createGenesisState = undefined;
      this.#onFaultTestHook = undefined;
      this.#catalog = buildFallbackCatalog(clonedInitial);
    } else {
      this.#reducer = reducerOrOptions.reducer ?? defaultReducer;
      this.#validateAction = reducerOrOptions.validateAction;
      this.#kernel = reducerOrOptions.kernel;
      this.#sessionMode = reducerOrOptions.sessionMode ?? "solo";
      this.#humanRole = reducerOrOptions.humanRole ?? "insurgent";
      this.#undoAllowlist = reducerOrOptions.undoAllowlist ?? DEFAULT_UNDO_ALLOWLIST;
      this.#expectedDeckMultiset = reducerOrOptions.expectedDeckMultiset
        ? [...reducerOrOptions.expectedDeckMultiset]
        : undefined;
      this.#replayHeaderOverrides = reducerOrOptions.replayHeader;
      this.#createGenesisState = reducerOrOptions.createGenesisState;
      this.#onFaultTestHook = reducerOrOptions.onFaultTestHook;
      this.#catalog = reducerOrOptions.catalog
        ? deepCloneJson(reducerOrOptions.catalog)
        : this.#kernel !== undefined
          ? buildPublicCatalogFromKernel(this.#kernel, clonedInitial.scenarioId)
          : buildFallbackCatalog(clonedInitial);
    }

    const templateMap = new Map<UnitTemplateId, UnitTemplateDef>();
    for (const unit of this.#catalog.units) {
      templateMap.set(unit.id, unit);
    }
    this.#unitTemplatesById = templateMap;

    // Ensure Phase 1 states always initialize viewRevisions cleanly.
    if (isPhase1State(clonedInitial, this.#kernel !== undefined) && clonedInitial.viewRevisions === undefined) {
      this.#state = {
        ...clonedInitial,
        viewRevisions: { insurgent: 0, hegemony: 0 },
      };
    } else {
      this.#state = clonedInitial;
    }

    this.#undoState = createInitialUndoState(this.#sessionMode);
    this.#promptTokens = this.#syncPromptTokens(this.#promptTokens, this.#state, null);
    const initialHistory = this.#cloneProjectedHistory();
    this.#stageRemainingEvents(initialHistory, this.#state, true);
    this.#state = this.#attachEventVisibility(this.#state, initialHistory);
    this.#commitProjectedHistory(initialHistory);
    this.#stateHashesByRevision[this.#state.revision] = this.#computeCurrentStateHash(
      this.#state,
      this.#barrierCommitments,
    );
    this.#initialGenesisState = deepCloneJson(this.#state);
    this.#initialGenesisHash = this.#stateHashesByRevision[this.#state.revision]!;
    this.#activeInitialBoard =
      this.#initialGenesisState.board !== undefined
        ? deepCloneJson(this.#initialGenesisState.board)
        : undefined;
    this.#activeInitialRevealGrants =
      this.#initialGenesisState.revealGrants !== undefined
        ? deepCloneJson(this.#initialGenesisState.revealGrants)
        : undefined;
  }

  #makeViewVersion<R extends Role>(
    role: R,
    revision: number,
    sessionGeneration: number = this.#sessionGeneration,
  ): ViewVersion<R> {
    return { role, revision, sessionGeneration };
  }

  #matchesSessionGeneration(expected: ViewVersion): boolean {
    if (expected.sessionGeneration === undefined) {
      return this.#sessionGeneration === 0;
    }
    return (
      Number.isSafeInteger(expected.sessionGeneration) &&
      expected.sessionGeneration === this.#sessionGeneration
    );
  }

  #cloneProjectedHistory(): StagedProjectedHistory {
    const clonedVis: Record<number, Record<Role, EntityId[]>> = {};
    for (const [seqKey, entry] of Object.entries(this.#eventVisibilityBySeq)) {
      clonedVis[Number(seqKey)] = {
        insurgent: [...entry.insurgent],
        hegemony: [...entry.hegemony],
      };
    }
    return {
      eventsByRole: {
        insurgent: [...this.#projectedEventsByRole.insurgent],
        hegemony: [...this.#projectedEventsByRole.hegemony],
      },
      beatsByRole: {
        insurgent: [...this.#projectedBeatsByRole.insurgent],
        hegemony: [...this.#projectedBeatsByRole.hegemony],
      },
      globalToLocalSeqByRole: {
        insurgent: new Map(this.#globalToLocalSeqByRole.insurgent),
        hegemony: new Map(this.#globalToLocalSeqByRole.hegemony),
      },
      eventVisibilityBySeq: clonedVis,
      projectedEventCount: this.#projectedEventCount,
    };
  }

  #commitProjectedHistory(staged: StagedProjectedHistory): void {
    this.#projectedEventsByRole = staged.eventsByRole;
    this.#projectedBeatsByRole = staged.beatsByRole;
    this.#globalToLocalSeqByRole = staged.globalToLocalSeqByRole;
    this.#eventVisibilityBySeq = staged.eventVisibilityBySeq;
    this.#projectedEventCount = staged.projectedEventCount;
  }

  #attachEventVisibility(state: GameState, staged: StagedProjectedHistory): GameState {
    if (state.board === undefined || state.events === undefined || state.events.length === 0) {
      return state;
    }
    const visMap: Record<number, { readonly insurgent: readonly EntityId[]; readonly hegemony: readonly EntityId[] }> = {};
    for (const evt of state.events) {
      const entry = staged.eventVisibilityBySeq[evt.seq];
      if (entry !== undefined) {
        visMap[evt.seq] = {
          insurgent: [...entry.insurgent],
          hegemony: [...entry.hegemony],
        };
      }
    }
    return {
      ...state,
      eventVisibilityBySeq: visMap,
    };
  }

  #stageEvents(
    staged: StagedProjectedHistory,
    newEvents: readonly DomainEvent[],
    occurrenceState: GameState,
    useExistingVisibilityMap = false,
  ): void {
    if (newEvents.length === 0) {
      return;
    }
    this.#onFaultTestHook?.("during_event_materialization", occurrenceState);
    // Validate transient revealGrants (including turn expiry) BEFORE materializing any event (TA-P1-4, F3).
    const grantViolations = validateRevealGrants(
      occurrenceState.revealGrants,
      occurrenceState.board,
      {
        ...(Number.isSafeInteger(occurrenceState.turn) ? { currentTurn: occurrenceState.turn } : {}),
        keepMobileRevealed: this.#getRulesetConfig().variantFlags.keepMobileRevealed,
        ...(occurrenceState.board !== undefined ? { units: occurrenceState.board.units } : {}),
        unitTemplatesById: this.#unitTemplatesById,
      },
    );
    if (grantViolations.length > 0) {
      throw new Error(
        `Invalid transient revealGrants: ${grantViolations.map((v) => v.code).join(", ")}.`,
      );
    }
    const eventOpts = this.#buildEventProjectionOptions(occurrenceState);
    for (const evt of newEvents) {
      let visEntry: Record<Role, EntityId[]> | undefined;
      if (occurrenceState.board !== undefined) {
        const existing =
          useExistingVisibilityMap &&
          occurrenceState.eventVisibilityBySeq !== undefined &&
          Object.hasOwn(occurrenceState.eventVisibilityBySeq, evt.seq)
            ? occurrenceState.eventVisibilityBySeq[evt.seq]
            : undefined;
        if (existing !== undefined) {
          visEntry = {
            insurgent: [...existing.insurgent],
            hegemony: [...existing.hegemony],
          };
        } else {
          visEntry = {
            insurgent: [
              ...collectConcealedEnemyUnitIds(occurrenceState.board, "insurgent", eventOpts),
            ].sort(compareOrdinal),
            hegemony: [
              ...collectConcealedEnemyUnitIds(occurrenceState.board, "hegemony", eventOpts),
            ].sort(compareOrdinal),
          };
        }
        staged.eventVisibilityBySeq[evt.seq] = visEntry;
      }
      for (const role of CANONICAL_ROLE_ORDER) {
        if (evt.visibility !== "public" && evt.visibility !== role) {
          continue;
        }
        const localSeq = staged.eventsByRole[role].length + 1;
        staged.globalToLocalSeqByRole[role].set(evt.seq, localSeq);
        const { entry, beat } = materializeSingleEventForRole(
          evt,
          role,
          localSeq,
          staged.globalToLocalSeqByRole[role],
          visEntry !== undefined
            ? { ...eventOpts, overrideConcealedEnemyUnitIds: new Set(visEntry[role]) }
            : eventOpts,
        );
        staged.eventsByRole[role].push(entry);
        staged.beatsByRole[role].push(beat);
      }
      staged.projectedEventCount += 1;
    }
  }

  #stageRemainingEvents(
    staged: StagedProjectedHistory,
    state: GameState,
    useExistingVisibilityMap = false,
  ): void {
    const events = state.events;
    if (events === undefined || events.length <= staged.projectedEventCount) {
      return;
    }
    this.#stageEvents(staged, events.slice(staged.projectedEventCount), state, useExistingVisibilityMap);
  }

  #stageImportedProjectedHistory(
    state: GameState,
    persisted?: ProjectedRoleHistorySnapshot,
  ): StagedProjectedHistory {
    const clonedVis: Record<number, Record<Role, EntityId[]>> = {};
    if (state.eventVisibilityBySeq !== undefined) {
      for (const [seqKey, entry] of Object.entries(state.eventVisibilityBySeq)) {
        clonedVis[Number(seqKey)] = {
          insurgent: [...entry.insurgent],
          hegemony: [...entry.hegemony],
        };
      }
    }
    const staged: StagedProjectedHistory = {
      eventsByRole: { insurgent: [], hegemony: [] },
      beatsByRole: { insurgent: [], hegemony: [] },
      globalToLocalSeqByRole: { insurgent: new Map(), hegemony: new Map() },
      eventVisibilityBySeq: clonedVis,
      projectedEventCount: 0,
    };

    if (persisted !== undefined) {
      staged.eventsByRole.insurgent.push(...deepCloneJson([...persisted.eventsByRole.insurgent]));
      staged.eventsByRole.hegemony.push(...deepCloneJson([...persisted.eventsByRole.hegemony]));
      staged.beatsByRole.insurgent.push(...deepCloneJson([...persisted.beatsByRole.insurgent]));
      staged.beatsByRole.hegemony.push(...deepCloneJson([...persisted.beatsByRole.hegemony]));
      staged.projectedEventCount = persisted.projectedEventCount;
      // Rebuild global-to-local seq map for the already-projected prefix so future causalParentSeq links resolve.
      const events = state.events ?? [];
      for (const role of CANONICAL_ROLE_ORDER) {
        let localSeq = 0;
        for (let i = 0; i < staged.projectedEventCount && i < events.length; i += 1) {
          const evt = events[i]!;
          if (evt.visibility === "public" || evt.visibility === role) {
            localSeq += 1;
            staged.globalToLocalSeqByRole[role].set(evt.seq, localSeq);
          }
        }
      }
      return staged;
    }
    this.#stageRemainingEvents(staged, state, true);
    return staged;
  }

  #stageNotifications(
    changedRoles: readonly Role[],
    stagedHistory: StagedProjectedHistory,
    beforeEventCursors: Readonly<Record<Role, number>>,
    observedByRole: Readonly<Record<Role, ObservedState>>,
    viewRevsByRole: Readonly<Record<Role, number>>,
    sessionGeneration: number,
  ): {
    readonly beatsByRole: Record<Role, readonly PresentationBeat[]>;
    readonly notifications: readonly QueuedNotification[];
  } {
    const beatsByRole: Record<Role, readonly PresentationBeat[]> = {
      insurgent: deepCloneJson(
        stagedHistory.beatsByRole.insurgent.filter((b) => b.seq > beforeEventCursors.insurgent),
      ),
      hegemony: deepCloneJson(
        stagedHistory.beatsByRole.hegemony.filter((b) => b.seq > beforeEventCursors.hegemony),
      ),
    };

    const notifications: QueuedNotification[] = [];
    for (const r of changedRoles) {
      notifications.push({
        role: r,
        update: {
          view: this.#makeViewVersion(r, viewRevsByRole[r], sessionGeneration),
          observed: deepCloneJson(observedByRole[r]),
          beats: deepCloneJson(beatsByRole[r]),
        },
      });
    }
    return { beatsByRole, notifications };
  }

  #dispatchNotifications(notifications: readonly QueuedNotification[]): void {
    for (const item of notifications) {
      this.#notificationQueue.push(item);
    }
    if (this.#dispatchingNotifications) {
      return;
    }
    this.#dispatchingNotifications = true;
    try {
      while (this.#notificationQueue.length > 0) {
        const next = this.#notificationQueue.shift()!;
        const listeners = this.#listenersByRole[next.role];
        if (listeners.size === 0) {
          continue;
        }
        for (const listener of [...listeners]) {
          try {
            listener(deepCloneJson(next.update));
          } catch {
            // Post-commit listener faults never roll back authoritative state.
          }
        }
      }
    } finally {
      this.#dispatchingNotifications = false;
    }
  }

  #computeCurrentStateHash(
    state: GameState,
    barrier: BarrierCommitments | null,
  ): string {
    return computeStateHash(state, {
      barrierCommitments: barrier,
    });
  }

  #getActiveInternalPromptId(
    state: GameState,
    role: Role,
    barrier: BarrierCommitments | null,
  ): PromptId | null {
    const window = state.activeDecisionWindow;
    if (window === undefined || window === null) {
      return null;
    }
    if (window.mode === "single") {
      return window.prompt.role === role ? window.prompt.promptId : null;
    }
    if (hasRoleCommitted(barrier, window.barrierId, role)) {
      return null;
    }
    const found = window.prompts.find((p) => p.role === role);
    return found !== undefined ? found.promptId : null;
  }

  #syncPromptTokens(
    base: SeatPromptTokenSnapshot,
    state: GameState,
    barrier: BarrierCommitments | null,
  ): {
    nextSeqByRole: Record<Role, number>;
    activeTokenByRole: Record<
      Role,
      { readonly internalPromptId: PromptId; readonly publicToken: PromptId } | null
    >;
  } {
    const nextSeqByRole: Record<Role, number> = {
      insurgent: base.nextSeqByRole.insurgent,
      hegemony: base.nextSeqByRole.hegemony,
    };
    const activeTokenByRole: Record<
      Role,
      { readonly internalPromptId: PromptId; readonly publicToken: PromptId } | null
    > = {
      insurgent: base.activeTokenByRole.insurgent,
      hegemony: base.activeTokenByRole.hegemony,
    };

    for (const role of CANONICAL_ROLE_ORDER) {
      const internalId = this.#getActiveInternalPromptId(state, role, barrier);
      if (internalId === null) {
        activeTokenByRole[role] = null;
      } else if (activeTokenByRole[role]?.internalPromptId !== internalId) {
        nextSeqByRole[role] = checkedIncrementSafeInt(
          nextSeqByRole[role],
          `promptTokenState.nextSeqByRole.${role}`,
        );
        const prefix = role === "insurgent" ? "ins" : "heg";
        activeTokenByRole[role] = {
          internalPromptId: internalId,
          publicToken: `seat_${prefix}_${nextSeqByRole[role]}`,
        };
      }
    }

    return { nextSeqByRole, activeTokenByRole };
  }

  #buildEventProjectionOptions(state: GameState): EventProjectionOptions {
    return {
      ...(state.board !== undefined ? { board: state.board } : {}),
      unitTemplatesById: this.#unitTemplatesById,
      keepMobileRevealed: this.#getRulesetConfig().variantFlags.keepMobileRevealed,
      currentTurn: state.turn,
      ...(state.revealGrants !== undefined ? { revealGrants: state.revealGrants } : {}),
    };
  }

  #buildInvariantCheckOptions(): InvariantCheckOptions {
    return {
      ...(this.#expectedDeckMultiset !== undefined
        ? { expectedDeckMultiset: this.#expectedDeckMultiset }
        : {}),
      keepMobileRevealed: this.#getRulesetConfig().variantFlags.keepMobileRevealed,
      possessionCountsVisible: this.#getRulesetConfig().visibility.possessionCountsVisible,
      unitTemplatesById: this.#unitTemplatesById,
      ...(this.#activeInitialBoard !== undefined
        ? { initialBoard: this.#activeInitialBoard }
        : {}),
      ...(this.#activeInitialRevealGrants !== undefined
        ? { initialRevealGrants: this.#activeInitialRevealGrants }
        : {}),
    };
  }

  #getRulesetConfig(): RulesetConfig {
    return this.#kernel?.context.ruleset.config ?? this.#catalog.ruleset;
  }

  #buildProjectionOptions(
    state: GameState,
    role: Role,
    barrier: BarrierCommitments | null,
    undoState: SerializedUndoState,
    promptTokens: SeatPromptTokenSnapshot,
    initialGenesisOverride?: {
      readonly board: StarSystemBoardState | undefined;
      readonly revealGrants: readonly RevealGrant[] | undefined;
    },
  ): ProjectionOptions {
    const committedRoles =
      state.activeDecisionWindow?.mode === "simultaneous"
        ? getCommittedRoles(barrier, state.activeDecisionWindow.barrierId)
        : undefined;
    const undoStatus = getUndoStatusForSeat(
      undoState,
      this.#sessionMode,
      this.#humanRole,
      role,
      state.activeDecisionWindow,
    );
    const seatToken = promptTokens.activeTokenByRole[role]?.publicToken;
    const effInitialBoard =
      initialGenesisOverride !== undefined
        ? initialGenesisOverride.board
        : this.#activeInitialBoard;
    const effInitialGrants =
      initialGenesisOverride !== undefined
        ? initialGenesisOverride.revealGrants
        : this.#activeInitialRevealGrants;

    return {
      ruleset: this.#getRulesetConfig(),
      unitTemplatesById: this.#unitTemplatesById,
      ...(committedRoles !== undefined ? { barrierCommittedRoles: committedRoles } : {}),
      ...(seatToken !== undefined ? { seatPromptToken: seatToken } : {}),
      undoStatus,
      ...(effInitialBoard !== undefined ? { initialBoard: effInitialBoard } : {}),
      ...(effInitialGrants !== undefined ? { initialRevealGrants: effInitialGrants } : {}),
    };
  }

  #projectFor(
    state: GameState,
    role: Role,
    barrier: BarrierCommitments | null,
    undoState: SerializedUndoState,
    promptTokens: SeatPromptTokenSnapshot = this.#promptTokens,
    initialGenesisOverride?: {
      readonly board: StarSystemBoardState | undefined;
      readonly revealGrants: readonly RevealGrant[] | undefined;
    },
  ): ObservedState {
    if (!isPhase1State(state, this.#kernel !== undefined)) {
      return projectStateForSide(state, role);
    }
    return projectStateForSide(
      state,
      role,
      this.#buildProjectionOptions(
        state,
        role,
        barrier,
        undoState,
        promptTokens,
        initialGenesisOverride,
      ),
    );
  }

  getViewRevision(role: Role): number {
    if (this.#state.viewRevisions !== undefined) {
      return this.#state.viewRevisions[role];
    }
    return this.#state.revision;
  }

  getObservedState(role: Role): ObservedState {
    return this.#projectFor(this.#state, role, this.#barrierCommitments, this.#undoState);
  }

  getRoleView<R extends Role>(role: R): RoleView<R> {
    const observed = this.getObservedState(role);
    return {
      view: this.#makeViewVersion(role, this.getViewRevision(role)),
      observed,
      catalog: deepCloneJson(this.#catalog),
    };
  }

  getEventsForRole(role: Role, afterSeq: number): readonly EventLogEntry[] {
    return deepCloneJson(
      this.#projectedEventsByRole[role].filter((entry) => entry.seq > afterSeq),
    );
  }

  getAgentContinuation(): Readonly<Record<string, unknown>> | undefined {
    return this.#agentContinuation !== undefined
      ? deepCloneJson(this.#agentContinuation)
      : undefined;
  }

  setAgentContinuation(continuation: Readonly<Record<string, unknown>> | undefined): void {
    this.#agentContinuation =
      continuation !== undefined ? deepCloneJson(continuation) : undefined;
  }

  getUndoStatusForRole(role: Role): UndoStatus {
    return getUndoStatusForSeat(
      this.#undoState,
      this.#sessionMode,
      this.#humanRole,
      role,
      this.#state.activeDecisionWindow,
    );
  }

  subscribeRole<R extends Role>(
    role: R,
    listener: (update: ViewUpdate<R>) => void,
  ): () => void {
    const typed = listener as (update: ViewUpdate<Role>) => void;
    this.#listenersByRole[role].add(typed);
    return () => {
      this.#listenersByRole[role].delete(typed);
    };
  }

  createSeatClient<R extends Role>(role: R): SeatClient<R> {
    return new LocalSeatClient<R>(this, role);
  }

  createSessionStorageClient(): SessionStorageClient {
    return new LocalSessionStorageClient(this);
  }

  /**
   * Advances a newly initialized kernel-backed state to its first actionable decision window
   * (or terminal outcome) via `phaseDriver.advance`. Atomic: rolls back on any error/invariant fault.
   */
  bootstrap(): { readonly ok: true } | { readonly ok: false; readonly code: ActionErrorCode; readonly message: string } {
    if (this.#kernel === undefined) {
      return { ok: true };
    }
    if (this.#state.activeDecisionWindow !== undefined && this.#state.activeDecisionWindow !== null) {
      return { ok: true };
    }

    const beforeViewSig: Record<Role, string> = {
      insurgent: computeCanonicalViewSignature(this.getObservedState("insurgent")),
      hegemony: computeCanonicalViewSignature(this.getObservedState("hegemony")),
    };
    const beforeEventCursors: Record<Role, number> = {
      insurgent: countVisibleEventsForRole(this.#state.events, "insurgent"),
      hegemony: countVisibleEventsForRole(this.#state.events, "hegemony"),
    };

    try {
      const working = deepCloneJson(this.#state);
      const stagedHistory = this.#cloneProjectedHistory();
      const run = runScheduler(working, this.#kernel, undefined, {
        onEventsEmitted: (newEvents, occurrenceState) => {
          this.#stageEvents(stagedHistory, newEvents, occurrenceState);
        },
      });
      if (!run.ok) {
        return { ok: false, code: "ENGINE_FAULT", message: STATIC_ERROR_MESSAGES.ENGINE_FAULT };
      }
      const nextStateBase = run.state;
      const inv = checkStateInvariants(nextStateBase, this.#buildInvariantCheckOptions());
      if (!inv.ok) {
        return { ok: false, code: "ENGINE_FAULT", message: STATIC_ERROR_MESSAGES.ENGINE_FAULT };
      }

      this.#stageRemainingEvents(stagedHistory, nextStateBase);

      const prevRevs = this.#state.viewRevisions ?? { insurgent: 0, hegemony: 0 };
      const changedRoles: Role[] = [];
      const nextRevs = { insurgent: prevRevs.insurgent, hegemony: prevRevs.hegemony };
      const nextPromptTokens = this.#syncPromptTokens(this.#promptTokens, nextStateBase, null);

      for (const role of CANONICAL_ROLE_ORDER) {
        const nextObs = this.#projectFor(nextStateBase, role, null, this.#undoState, nextPromptTokens);
        const nextSig = computeCanonicalViewSignature(nextObs);
        if (nextSig !== beforeViewSig[role]) {
          nextRevs[role] = checkedIncrementSafeInt(nextRevs[role], `viewRevisions.${role}`);
          changedRoles.push(role);
        }
      }

      const committed: GameState = this.#attachEventVisibility(
        {
          ...nextStateBase,
          viewRevisions: nextRevs,
        },
        stagedHistory,
      );
      const postInv = checkStateInvariants(committed, this.#buildInvariantCheckOptions());
      if (!postInv.ok) {
        return { ok: false, code: "ENGINE_FAULT", message: STATIC_ERROR_MESSAGES.ENGINE_FAULT };
      }
      const committedHash = this.#computeCurrentStateHash(committed, null);
      const stagedHashes: Record<number, string> = {
        ...this.#stateHashesByRevision,
        [committed.revision]: committedHash,
      };
      const stagedObservedByRole: Record<Role, ObservedState> = {
        insurgent: this.#projectFor(committed, "insurgent", null, this.#undoState, nextPromptTokens),
        hegemony: this.#projectFor(committed, "hegemony", null, this.#undoState, nextPromptTokens),
      };
      const { notifications } = this.#stageNotifications(
        changedRoles,
        stagedHistory,
        beforeEventCursors,
        stagedObservedByRole,
        nextRevs,
        this.#sessionGeneration,
      );

      // Atomic commit (zero fallible work between mutations).
      this.#state = committed;
      this.#barrierCommitments = null;
      this.#promptTokens = nextPromptTokens;
      this.#stateHashesByRevision = stagedHashes;
      this.#commitProjectedHistory(stagedHistory);
      if (committed.revision === 0) {
        this.#initialGenesisState = deepCloneJson(committed);
        this.#initialGenesisHash = committedHash;
      }

      this.#dispatchNotifications(notifications);
      return { ok: true };
    } catch {
      return { ok: false, code: "ENGINE_FAULT", message: STATIC_ERROR_MESSAGES.ENGINE_FAULT };
    }
  }

  /**
   * Phase 1 bound-seat command transaction pipeline.
   * Strict isolated working-state clone & rollback on ANY throw/fault/invariant violation.
   */
  submitDecision<R extends Role>(role: R, cmd: DecisionSubmission<R>): SeatResult<R> {
    if (this.#kernel === undefined) {
      return makeSeatError("ENGINE_FAULT");
    }

    // 1. Authorize role, session generation, & viewRevision
    if (cmd.expectedView.role !== role) {
      return makeSeatError("UNEXPECTED_ROLE");
    }
    if (!this.#matchesSessionGeneration(cmd.expectedView)) {
      return makeSeatError("STALE_REVISION");
    }
    const currentViewRev = this.getViewRevision(role);
    if (cmd.expectedView.revision !== currentViewRev) {
      return makeSeatError("STALE_REVISION");
    }

    // 2. Authorize active DecisionWindow, role prompt, and promptId
    const window: DecisionWindow | null | undefined = this.#state.activeDecisionWindow;
    if (window === undefined || window === null) {
      return makeSeatError("UNEXPECTED_ROLE");
    }

    if (typeof cmd.promptId !== "string" || cmd.promptId.length === 0) {
      return makeSeatError("UNEXPECTED_PROMPT");
    }

    let matchedPrompt: VisiblePrompt | undefined;
    let internalPromptId: PromptId;
    const expectedSeatToken = this.#promptTokens.activeTokenByRole[role]?.publicToken;
    if (window.mode === "single") {
      if (window.prompt.role !== role) {
        return makeSeatError("UNEXPECTED_ROLE");
      }
      if (expectedSeatToken === undefined || expectedSeatToken !== cmd.promptId) {
        return makeSeatError("UNEXPECTED_PROMPT");
      }
      internalPromptId = window.prompt.promptId;
      matchedPrompt = {
        promptId: expectedSeatToken,
        role: window.prompt.role,
        kind: window.prompt.kind,
        context: projectPromptContext(window.prompt.kind, window.prompt.context),
      };
    } else {
      const rolePrompt = window.prompts.find((p) => p.role === role);
      if (rolePrompt === undefined || hasRoleCommitted(this.#barrierCommitments, window.barrierId, role)) {
        return makeSeatError("UNEXPECTED_ROLE");
      }
      if (expectedSeatToken === undefined || expectedSeatToken !== cmd.promptId) {
        return makeSeatError("UNEXPECTED_PROMPT");
      }
      internalPromptId = rolePrompt.promptId;
      matchedPrompt = {
        promptId: expectedSeatToken,
        role: rolePrompt.role,
        kind: rolePrompt.kind,
        context: projectPromptContext(rolePrompt.kind, rolePrompt.context),
      };
    }

    // 3. Clone & JSON-validate action payload
    let clonedAction: GameAction;
    try {
      clonedAction = deepCloneJson(cmd.action);
    } catch {
      return makeSeatError("INVALID_ACTION");
    }

    // 4. Validate observable intent via IntentKernel
    const currentObserved = this.getObservedState(role);
    try {
      const validation = this.#kernel.intents.validateIntent(
        currentObserved,
        matchedPrompt,
        clonedAction,
        this.#catalog,
      );
      if (!validation.valid) {
        return makeSeatError("INVALID_ACTION");
      }
    } catch {
      return makeSeatError("ENGINE_FAULT");
    }

    // Snapshot pre-commit signatures and event cursors for both roles.
    const beforeState = this.#state;
    const beforeSigs: Record<Role, string> = {
      insurgent: computeCanonicalViewSignature(this.getObservedState("insurgent")),
      hegemony: computeCanonicalViewSignature(this.getObservedState("hegemony")),
    };
    const beforeEventCursors: Record<Role, number> = {
      insurgent: countVisibleEventsForRole(beforeState.events, "insurgent"),
      hegemony: countVisibleEventsForRole(beforeState.events, "hegemony"),
    };
    const prevViewRevs: Readonly<Record<Role, number>> = beforeState.viewRevisions ?? {
      insurgent: 0,
      hegemony: 0,
    };

    // 5. Isolated working-state transaction
    try {
      let workingState = deepCloneJson(beforeState);
      let workingBarrier =
        this.#barrierCommitments !== null ? deepCloneJson(this.#barrierCommitments) : null;
      const stagedHistory = this.#cloneProjectedHistory();

      this.#onFaultTestHook?.("after_clone", workingState);

      const hadSimultaneousWindow = window.mode === "simultaneous";
      let transactionFlags: TransactionUndoFlags | undefined;

      if (window.mode === "simultaneous") {
        workingBarrier = recordBarrierCommitment(workingBarrier, window, role, clonedAction);
        if (isBarrierComplete(workingBarrier, window)) {
          const canonicalActions = collectCanonicalBarrierActions(workingBarrier, window);
          workingBarrier = null;
          workingState = {
            ...workingState,
            activeDecisionWindow: null,
            pendingDecisions: [],
          };
          const run = runScheduler(
            workingState,
            this.#kernel,
            {
              kind: "simultaneous",
              actions: canonicalActions,
            },
            {
              onEventsEmitted: (newEvents, occurrenceState) => {
                this.#stageEvents(stagedHistory, newEvents, occurrenceState);
              },
            },
          );
          if (!run.ok) {
            return makeSeatError("ENGINE_FAULT");
          }
          workingState = run.state;
          transactionFlags = run.undoFlags;
        }
        // Else: barrier still waiting on peer seat; keep activeDecisionWindow intact!
      } else {
        workingState = {
          ...workingState,
          activeDecisionWindow: null,
          pendingDecisions: [],
        };
        const run = runScheduler(
          workingState,
          this.#kernel,
          {
            kind: "action",
            role,
            action: clonedAction,
          },
          {
            onEventsEmitted: (newEvents, occurrenceState) => {
              this.#stageEvents(stagedHistory, newEvents, occurrenceState);
            },
          },
        );
        if (!run.ok) {
          return makeSeatError("ENGINE_FAULT");
        }
        workingState = run.state;
        transactionFlags = run.undoFlags;
      }

      this.#onFaultTestHook?.("after_scheduler", workingState);

      // 6. Authoritative revision increment (+1) & command log append
      const nextRevision = checkedIncrementSafeInt(beforeState.revision, "revision");
      const recorded: RecordedAction = {
        revision: nextRevision,
        turn: beforeState.turn,
        phase: beforeState.phase,
        role,
        promptId: internalPromptId,
        gameAction: deepCloneJson(clonedAction),
        action: {
          type: clonedAction.kind,
          promptId: internalPromptId,
          data: deepCloneJson(clonedAction.payload),
        },
      };

      workingState = {
        ...workingState,
        revision: nextRevision,
        actionLog: [...workingState.actionLog, recorded],
      };

      // 7. Validate committed-boundary stage invariants
      const inv = checkStateInvariants(workingState, this.#buildInvariantCheckOptions());
      if (!inv.ok) {
        return makeSeatError("ENGINE_FAULT");
      }

      this.#onFaultTestHook?.("after_invariants", workingState);

      // Stage any remaining unmaterialized events before computing final views/hashes (C-P1-2, C-P1-4).
      this.#stageRemainingEvents(stagedHistory, workingState);

      // 8. Stage seat-local prompt tokens, evaluate opponent view delta, and compute nextUndoState
      const nextPromptTokens = this.#syncPromptTokens(
        this.#promptTokens,
        workingState,
        workingBarrier,
      );
      const opponentRole: Role = role === "insurgent" ? "hegemony" : "insurgent";
      const prelimOppObs = this.#projectFor(
        workingState,
        opponentRole,
        workingBarrier,
        this.#undoState,
        nextPromptTokens,
      );
      const opponentViewChanged =
        computeCanonicalViewSignature(prelimOppObs) !== beforeSigs[opponentRole];
      const opponentEventsIncreased =
        countVisibleEventsForRole(workingState.events, opponentRole) >
        beforeEventCursors[opponentRole];

      const nextUndoState = evaluateUndoAfterCommand({
        sessionMode: this.#sessionMode,
        humanRole: this.#humanRole,
        actingRole: role,
        actionKind: clonedAction.kind,
        allowlist: this.#undoAllowlist,
        beforeState,
        afterState: workingState,
        beforeViewRevision: prevViewRevs[role],
        opponentViewChanged,
        opponentEventsIncreased,
        hadSimultaneousWindow,
        previousUndoState: this.#undoState,
        ...(transactionFlags !== undefined ? { transactionFlags } : {}),
      });

      // 9. Compute final canonical view signatures for both roles (including final undoStatus)
      //    and increment viewRevisions[r] iff role r's canonical projection changed.
      const nextViewRevs = {
        insurgent: prevViewRevs.insurgent,
        hegemony: prevViewRevs.hegemony,
      };
      const changedRoles: Role[] = [];

      for (const r of CANONICAL_ROLE_ORDER) {
        const candidateObs = this.#projectFor(
          workingState,
          r,
          workingBarrier,
          nextUndoState,
          nextPromptTokens,
        );
        const candidateSig = computeCanonicalViewSignature(candidateObs);
        if (candidateSig !== beforeSigs[r]) {
          nextViewRevs[r] = checkedIncrementSafeInt(nextViewRevs[r], `viewRevisions.${r}`);
          changedRoles.push(r);
        }
      }

      const committedState: GameState = this.#attachEventVisibility(
        {
          ...workingState,
          viewRevisions: nextViewRevs,
        },
        stagedHistory,
      );

      // Re-validate committed state AFTER viewRevision increments and visibility attachment (TA-P2-11).
      const postInv = checkStateInvariants(committedState, this.#buildInvariantCheckOptions());
      if (!postInv.ok) {
        return makeSeatError("ENGINE_FAULT");
      }

      this.#onFaultTestHook?.("before_commit", committedState);

      // Stage ALL hashes, history, observed views, notifications, and return result BEFORE mutating ANY live field (C-P1-4, C-P2-2).
      const committedHash = this.#computeCurrentStateHash(committedState, workingBarrier);
      const stagedHashes: Record<number, string> = {
        ...this.#stateHashesByRevision,
        [committedState.revision]: committedHash,
      };
      const stagedObservedByRole: Record<Role, ObservedState> = {
        insurgent: this.#projectFor(
          committedState,
          "insurgent",
          workingBarrier,
          nextUndoState,
          nextPromptTokens,
        ),
        hegemony: this.#projectFor(
          committedState,
          "hegemony",
          workingBarrier,
          nextUndoState,
          nextPromptTokens,
        ),
      };
      const { beatsByRole, notifications } = this.#stageNotifications(
        changedRoles,
        stagedHistory,
        beforeEventCursors,
        stagedObservedByRole,
        nextViewRevs,
        this.#sessionGeneration,
      );
      const returnResult: SeatResult<R> = {
        ok: true,
        view: this.#makeViewVersion(role, nextViewRevs[role], this.#sessionGeneration),
        observed: deepCloneJson(stagedObservedByRole[role]),
        beats: deepCloneJson(beatsByRole[role]),
      };

      // 10. Atomic commit (zero fallible work between mutations).
      this.#state = committedState;
      this.#barrierCommitments = workingBarrier;
      this.#undoState = nextUndoState;
      this.#promptTokens = nextPromptTokens;
      this.#stateHashesByRevision = stagedHashes;
      this.#commitProjectedHistory(stagedHistory);

      // 11. Post-commit FIFO notifications ONLY for seats whose viewRevision changed.
      //     Listener errors and reentrant mutations never roll back or alter `returnResult`.
      this.#dispatchNotifications(notifications);

      return returnResult;
    } catch {
      return makeSeatError("ENGINE_FAULT");
    }
  }

  /**
   * Executes safe local undo for `role` when an undo checkpoint is available.
   * Preserves monotonic `revision`, `viewRevisions`, `seq`, and allocators,
   * reissues fresh `promptId`s, and appends an explicit undo record.
   */
  undoForRole<R extends Role>(role: R, expected: ViewVersion<R>): SeatResult<R> {
    if (expected.role !== role) {
      return makeSeatError("UNEXPECTED_ROLE");
    }
    if (!this.#matchesSessionGeneration(expected)) {
      return makeSeatError("STALE_REVISION");
    }
    const currentViewRev = this.getViewRevision(role);
    if (expected.revision !== currentViewRev) {
      return makeSeatError("STALE_REVISION");
    }
    // Independently enforce public undo eligibility (C-P1-5).
    const publicEligibility = this.getUndoStatusForRole(role);
    if (
      !publicEligibility.available ||
      this.#barrierCommitments !== null ||
      this.#sessionMode !== "solo" ||
      role !== this.#humanRole ||
      this.#undoState.checkpoint === null ||
      this.#undoState.checkpoint.role !== role
    ) {
      return makeSeatError("INVALID_ACTION");
    }

    const beforeEventCursors: Record<Role, number> = {
      insurgent: countVisibleEventsForRole(this.#state.events, "insurgent"),
      hegemony: countVisibleEventsForRole(this.#state.events, "hegemony"),
    };

    try {
      const { state: undoneState, nextUndoState } = applyUndoCheckpoint(
        this.#state,
        this.#undoState.checkpoint,
      );

      const inv = checkStateInvariants(undoneState, this.#buildInvariantCheckOptions());
      if (!inv.ok) {
        return makeSeatError("ENGINE_FAULT");
      }

      const stagedHistory = this.#cloneProjectedHistory();
      this.#stageRemainingEvents(stagedHistory, undoneState);
      const committedUndoneState = this.#attachEventVisibility(undoneState, stagedHistory);

      const postInv = checkStateInvariants(committedUndoneState, this.#buildInvariantCheckOptions());
      if (!postInv.ok) {
        return makeSeatError("ENGINE_FAULT");
      }

      const nextPromptTokens = this.#syncPromptTokens(this.#promptTokens, committedUndoneState, null);
      const committedHash = this.#computeCurrentStateHash(committedUndoneState, null);
      const stagedHashes: Record<number, string> = {
        ...this.#stateHashesByRevision,
        [committedUndoneState.revision]: committedHash,
      };
      const nextViewRevs = committedUndoneState.viewRevisions ?? {
        insurgent: committedUndoneState.revision,
        hegemony: committedUndoneState.revision,
      };
      const stagedObservedByRole: Record<Role, ObservedState> = {
        insurgent: this.#projectFor(committedUndoneState, "insurgent", null, nextUndoState, nextPromptTokens),
        hegemony: this.#projectFor(committedUndoneState, "hegemony", null, nextUndoState, nextPromptTokens),
      };
      const { beatsByRole, notifications } = this.#stageNotifications(
        [role],
        stagedHistory,
        beforeEventCursors,
        stagedObservedByRole,
        nextViewRevs,
        this.#sessionGeneration,
      );
      const returnResult: SeatResult<R> = {
        ok: true,
        view: this.#makeViewVersion(role, nextViewRevs[role], this.#sessionGeneration),
        observed: deepCloneJson(stagedObservedByRole[role]),
        beats: deepCloneJson(beatsByRole[role]),
      };

      // Atomic commit (zero fallible work between mutations).
      this.#state = committedUndoneState;
      this.#barrierCommitments = null;
      this.#undoState = nextUndoState;
      this.#promptTokens = nextPromptTokens;
      this.#stateHashesByRevision = stagedHashes;
      this.#commitProjectedHistory(stagedHistory);

      // Only the undoing seat's viewRevision changed.
      this.#dispatchNotifications(notifications);

      return returnResult;
    } catch {
      return makeSeatError("ENGINE_FAULT");
    }
  }

  /**
   * Builds the deterministic `ReplayHeader` for this host session.
   */
  getReplayHeader(): ReplayHeader {
    const campaignFingerprint =
      this.#state.campaignFingerprint ??
      this.#replayHeaderOverrides?.campaignFingerprint ??
      computeCanonicalHash(this.#catalog.manifest);
    const rulesFingerprint =
      this.#state.rulesFingerprint ??
      this.#replayHeaderOverrides?.rulesFingerprint ??
      this.#kernel?.context.ruleset.fingerprint ??
      computeCanonicalHash(this.#getRulesetConfig());

    return {
      formatVersion: 1,
      stateSchemaVersion: this.#replayHeaderOverrides?.stateSchemaVersion ?? 1,
      commandSchemaVersion: this.#replayHeaderOverrides?.commandSchemaVersion ?? 1,
      rulesVersion: this.#replayHeaderOverrides?.rulesVersion ?? "0.1.0",
      rulesFingerprint,
      campaignId: this.#state.campaignId,
      campaignVersion:
        this.#replayHeaderOverrides?.campaignVersion ?? this.#catalog.manifest.version,
      campaignFingerprint,
      scenarioId: this.#state.scenarioId,
      setup: this.#replayHeaderOverrides?.setup ?? {},
      rng: {
        algorithm: RNG_ALGORITHM,
        initializationVersion: RNG_INITIALIZATION_VERSION,
        seed: this.#state.rng.seed,
      },
    };
  }

  /**
   * Exports a tamper-evident authoritative `OpaqueSaveBlob` (local-session only).
   */
  exportSave(
    agentContinuations?: readonly AgentContinuationState[],
    agentContinuation?: Readonly<Record<string, unknown>>,
  ): OpaqueSaveBlob {
    const header = this.getReplayHeader();
    const stateClone = deepCloneJson(this.#state);
    const barrierClone =
      this.#barrierCommitments !== null ? deepCloneJson(this.#barrierCommitments) : null;
    const effectiveAgentContinuation =
      agentContinuation !== undefined
        ? deepCloneJson(agentContinuation)
        : this.#agentContinuation !== undefined
          ? deepCloneJson(this.#agentContinuation)
          : undefined;
    const stateHash = this.#computeCurrentStateHash(
      stateClone,
      barrierClone,
    );
    const stateHashesByRevision: Record<number, string> = {
      ...this.#stateHashesByRevision,
      [stateClone.revision]: stateHash,
    };
    const snapshot: AuthoritativeSaveSnapshot = {
      header,
      state: stateClone,
      stateHash,
      stateHashVersion: 2,
      barrierCommitments: barrierClone,
      undoState: deepCloneJson(this.#undoState),
      replayPosition: stateClone.actionLog.length,
      stateHashesByRevision,
      promptTokenState: deepCloneJson(this.#promptTokens),
      projectedHistory: {
        projectionVersion: CURRENT_PROJECTION_POLICY_VERSION,
        eventsByRole: {
          insurgent: deepCloneJson(this.#projectedEventsByRole.insurgent),
          hegemony: deepCloneJson(this.#projectedEventsByRole.hegemony),
        },
        beatsByRole: {
          insurgent: deepCloneJson(this.#projectedBeatsByRole.insurgent),
          hegemony: deepCloneJson(this.#projectedBeatsByRole.hegemony),
        },
        projectedEventCount: this.#projectedEventCount,
      },
      ...(agentContinuations !== undefined
        ? { agentContinuations: deepCloneJson(agentContinuations) }
        : {}),
      ...(effectiveAgentContinuation !== undefined
        ? { agentContinuation: effectiveAgentContinuation }
        : {}),
    };
    return serializeSaveBlob(snapshot);
  }

  /**
   * Validates and imports an authoritative `OpaqueSaveBlob`.
   * Rejects checksum tampering, version/fingerprint mismatches, RNG corruption,
   * conservation failures, and continuation identity mismatches BEFORE replacing state.
   * Stages BOTH role projections and validates before mutating ANY live host field (R1-P1-4).
   */
  importSave(blob: OpaqueSaveBlob, customExpectations?: SaveValidationExpectations): void {
    const header = this.getReplayHeader();
    const baseExpectations: SaveValidationExpectations = customExpectations ?? {
      stateSchemaVersion: header.stateSchemaVersion,
      commandSchemaVersion: header.commandSchemaVersion,
      rulesVersion: header.rulesVersion,
      rulesFingerprint: header.rulesFingerprint,
      campaignId: header.campaignId,
      campaignVersion: header.campaignVersion,
      campaignFingerprint: header.campaignFingerprint,
      scenarioId: header.scenarioId,
      ...(this.#state.board !== undefined ? { requireBoard: true } : {}),
      ...(this.#expectedDeckMultiset !== undefined
        ? { invariants: { expectedDeckMultiset: this.#expectedDeckMultiset } }
        : {}),
    };
    let resolvedImportedInitialBoard: StarSystemBoardState | undefined = undefined;
    let resolvedImportedInitialGrants: readonly RevealGrant[] | undefined = undefined;
    const expectations: SaveValidationExpectations = {
      ...baseExpectations,
      unitTemplatesById: baseExpectations.unitTemplatesById ?? this.#unitTemplatesById,
      keepMobileRevealed:
        baseExpectations.keepMobileRevealed ??
        this.#getRulesetConfig().variantFlags.keepMobileRevealed,
      possessionCountsVisible:
        baseExpectations.possessionCountsVisible ??
        this.#getRulesetConfig().visibility.possessionCountsVisible,
      undoAllowlist: baseExpectations.undoAllowlist ?? this.#undoAllowlist,
      resolveInitialGenesis: (h: ReplayHeader) => {
        if (
          h.campaignId === this.#initialGenesisState.campaignId &&
          h.scenarioId === this.#initialGenesisState.scenarioId &&
          h.rng.seed === this.#initialGenesisState.rng.seed
        ) {
          resolvedImportedInitialBoard =
            this.#initialGenesisState.board !== undefined
              ? deepCloneJson(this.#initialGenesisState.board)
              : undefined;
          resolvedImportedInitialGrants =
            this.#initialGenesisState.revealGrants !== undefined
              ? deepCloneJson(this.#initialGenesisState.revealGrants)
              : undefined;
          return {
            ...(resolvedImportedInitialBoard !== undefined
              ? { board: resolvedImportedInitialBoard }
              : {}),
            ...(resolvedImportedInitialGrants !== undefined
              ? { revealGrants: resolvedImportedInitialGrants }
              : {}),
          };
        }
        if (this.#kernel !== undefined && this.#createGenesisState !== undefined) {
          const genesis = this.#resolveAuthoritativeGenesis(h);
          resolvedImportedInitialBoard =
            genesis.state.board !== undefined ? deepCloneJson(genesis.state.board) : undefined;
          resolvedImportedInitialGrants =
            genesis.state.revealGrants !== undefined
              ? deepCloneJson(genesis.state.revealGrants)
              : undefined;
          return {
            ...(resolvedImportedInitialBoard !== undefined
              ? { board: resolvedImportedInitialBoard }
              : {}),
            ...(resolvedImportedInitialGrants !== undefined
              ? { revealGrants: resolvedImportedInitialGrants }
              : {}),
          };
        }
        return undefined;
      },
      ...(this.#kernel !== undefined
        ? {
            verifyUndoCheckpointTransition: (ctx: UndoCheckpointVerificationContext) =>
              this.#verifyUndoCheckpointInSandbox(ctx),
            reconstructLegacyEventVisibility: (ctx: LegacyEventVisibilityReconstructionContext) =>
              this.#reconstructLegacyV2SaveViaGenesis(ctx),
          }
        : {}),
    };

    const snapshot = deserializeSaveBlob(blob, expectations);
    if (
      snapshot.projectedHistory === undefined &&
      (snapshot.state.events?.length ?? 0) > 0
    ) {
      throw new ReplayValidationError(
        "INVALID_CONTINUATION",
        "Save snapshot with historical events must include persisted projectedHistory.",
      );
    }
    const candidateState = snapshot.state;
    if (candidateState.revision === 0) {
      resolvedImportedInitialBoard =
        candidateState.board !== undefined ? deepCloneJson(candidateState.board) : undefined;
      resolvedImportedInitialGrants =
        candidateState.revealGrants !== undefined
          ? deepCloneJson(candidateState.revealGrants)
          : undefined;
    }
    const candidateBarrier = snapshot.barrierCommitments;
    const candidateUndo = snapshot.undoState ?? createInitialUndoState(this.#sessionMode);
    const candidateAgentContinuation =
      snapshot.agentContinuation !== undefined
        ? deepCloneJson(snapshot.agentContinuation)
        : undefined;
    const baseTokens: SeatPromptTokenSnapshot = snapshot.promptTokenState ?? {
      nextSeqByRole: { insurgent: 0, hegemony: 0 },
      activeTokenByRole: { insurgent: null, hegemony: null },
    };
    const candidatePromptTokens = this.#syncPromptTokens(
      baseTokens,
      candidateState,
      candidateBarrier,
    );
    const candidateHashes: Record<number, string> = {
      ...(snapshot.stateHashesByRevision ?? {}),
      [candidateState.revision]: snapshot.stateHash,
    };
    for (let rev = 0; rev <= candidateState.revision; rev += 1) {
      if (candidateHashes[rev] === undefined) {
        throw new ReplayValidationError(
          "INVALID_STATE_HASH_HISTORY",
          `Imported save is missing required historical state hash for revision ${rev}.`,
        );
      }
    }

    // F1: Whenever a rules kernel is installed, ALWAYS verify against an independently established
    // authoritative genesis state (never skip verification when stateHashesByRevision[0] differs!).
    if (this.#kernel !== undefined) {
      this.#verifyAgainstAuthoritativeGenesis(
        snapshot,
        candidateState,
        candidateHashes,
      );
    }

    const stagedHistory = this.#stageImportedProjectedHistory(
      candidateState,
      snapshot.projectedHistory,
    );
    const nextSessionGeneration = checkedIncrementSafeInt(
      this.#sessionGeneration,
      "sessionGeneration",
    );

    // Stage BOTH role projections, canonical signatures, and notification payloads BEFORE mutating ANY live field (C-P1-4).
    const importedGenesisOverride = {
      board: resolvedImportedInitialBoard,
      revealGrants: resolvedImportedInitialGrants,
    };
    const stagedObservedByRole: Record<Role, ObservedState> = {
      insurgent: this.#projectFor(
        candidateState,
        "insurgent",
        candidateBarrier,
        candidateUndo,
        candidatePromptTokens,
        importedGenesisOverride,
      ),
      hegemony: this.#projectFor(
        candidateState,
        "hegemony",
        candidateBarrier,
        candidateUndo,
        candidatePromptTokens,
        importedGenesisOverride,
      ),
    };
    computeCanonicalViewSignature(stagedObservedByRole.insurgent);
    computeCanonicalViewSignature(stagedObservedByRole.hegemony);

    const beforeEventCursors: Record<Role, number> = {
      insurgent: countVisibleEventsForRole(candidateState.events, "insurgent"),
      hegemony: countVisibleEventsForRole(candidateState.events, "hegemony"),
    };
    const candidateViewRevs = candidateState.viewRevisions ?? {
      insurgent: candidateState.revision,
      hegemony: candidateState.revision,
    };
    const { notifications } = this.#stageNotifications(
      CANONICAL_ROLE_ORDER,
      stagedHistory,
      beforeEventCursors,
      stagedObservedByRole,
      candidateViewRevs,
      nextSessionGeneration,
    );

    // Atomic swap only after full validation and staging succeed.
    this.#state = candidateState;
    this.#barrierCommitments = candidateBarrier;
    this.#undoState = candidateUndo;
    this.#promptTokens = candidatePromptTokens;
    this.#agentContinuation = candidateAgentContinuation;
    this.#stateHashesByRevision = candidateHashes;
    this.#activeInitialBoard = resolvedImportedInitialBoard;
    this.#activeInitialRevealGrants = resolvedImportedInitialGrants;
    this.#sessionGeneration = nextSessionGeneration;
    this.#commitProjectedHistory(stagedHistory);

    this.#dispatchNotifications(notifications);
  }

  /**
   * Phase 0 compatibility `GameHost.submitAction` implementation.
   * Disabled whenever a Phase 1 `RulesKernel` is installed (C-P1-7).
   */
  submitAction(envelope: ActionEnvelope): SubmitActionResult {
    if (this.#kernel !== undefined) {
      return makeLegacyError("INVALID_ACTION");
    }
    if (envelope.expectedRevision !== this.#state.revision) {
      return makeLegacyError("STALE_REVISION");
    }

    const matchingRoleDecisions = this.#state.pendingDecisions.filter(
      (d) => d !== null && typeof d === "object" && d.role === envelope.role,
    );
    if (matchingRoleDecisions.length === 0) {
      return makeLegacyError("UNEXPECTED_ROLE");
    }

    if (typeof envelope.action.promptId !== "string" || envelope.action.promptId.length === 0) {
      return makeLegacyError("UNEXPECTED_PROMPT");
    }

    if (!matchingRoleDecisions.some((d) => d.promptId === envelope.action.promptId)) {
      return makeLegacyError("UNEXPECTED_PROMPT");
    }

    let clonedEnvelope: ActionEnvelope;
    try {
      clonedEnvelope = {
        expectedRevision: envelope.expectedRevision,
        role: envelope.role,
        action: deepCloneJson(envelope.action),
      };
    } catch {
      return makeLegacyError("INVALID_ACTION");
    }

    if (this.#validateAction !== undefined) {
      try {
        const observed = this.getObservedState(envelope.role);
        const validation = this.#validateAction(observed, clonedEnvelope);
        if (!validation.valid) {
          return makeLegacyError("INVALID_ACTION");
        }
      } catch {
        return makeLegacyError("ENGINE_FAULT");
      }
    }

    let nextState: GameState;
    try {
      const workingState = deepCloneJson(this.#state);
      const candidate = this.#reducer(workingState, clonedEnvelope);
      if (candidate.revision !== this.#state.revision + 1) {
        return makeLegacyError("INVALID_ACTION");
      }
      nextState = deepCloneJson(candidate);
    } catch {
      return makeLegacyError("ENGINE_FAULT");
    }

    this.#state = nextState;
    this.#stateHashesByRevision[nextState.revision] = computeStateHash(nextState);
    return {
      ok: true,
      revision: this.#state.revision,
      observed: this.getObservedState(envelope.role),
    };
  }

  /**
   * Replays a single `RecordedAction` deterministically (used by `verifyReplay`).
   * Uses the shared strict command-record validator with zero legacy fallback in kernel mode (C-P2-6).
   */
  replayRecordedAction(record: RecordedAction): { readonly ok: boolean; readonly error?: string } {
    const validated = validateRecordedAction(record, {
      expectedRevision: this.#state.revision + 1,
      requirePhase1: this.#kernel !== undefined || this.#state.board !== undefined,
    });
    if (!validated.ok) {
      return {
        ok: false,
        error: `${validated.code}: ${validated.message}`,
      };
    }

    if (record.action.type === "system.undo") {
      if (
        this.#undoState.checkpoint === null ||
        this.#undoState.checkpoint.role !== record.role ||
        record.turn !== this.#undoState.checkpoint.state.turn ||
        record.phase !== this.#undoState.checkpoint.state.phase ||
        record.action.data?.["restoredCheckpointRevision"] !==
          this.#undoState.checkpoint.checkpointAuthoritativeRevision
      ) {
        return {
          ok: false,
          error:
            "INVALID_ACTION: Recorded undo turn/phase/restoredCheckpointRevision does not match live checkpoint.",
        };
      }
      const viewRev = this.getViewRevision(record.role);
      const res = this.undoForRole(
        record.role,
        this.#makeViewVersion(record.role, viewRev),
      );
      return res.ok ? { ok: true } : { ok: false, error: `${res.code}: ${res.message}` };
    }

    if (this.#kernel !== undefined) {
      if (record.turn !== this.#state.turn || record.phase !== this.#state.phase) {
        return {
          ok: false,
          error: "INVALID_ACTION: Recorded turn/phase does not match live state.",
        };
      }
      const activeToken = this.#promptTokens.activeTokenByRole[record.role];
      if (
        activeToken === null ||
        (record.promptId !== activeToken.internalPromptId &&
          record.promptId !== activeToken.publicToken)
      ) {
        return {
          ok: false,
          error: "UNEXPECTED_PROMPT: Recorded promptId does not match active seat prompt.",
        };
      }
      const viewRev = this.getViewRevision(record.role);
      const res = this.submitDecision(record.role, {
        expectedView: this.#makeViewVersion(record.role, viewRev),
        promptId: activeToken.publicToken,
        action: record.gameAction!,
      });
      return res.ok ? { ok: true } : { ok: false, error: `${res.code}: ${res.message}` };
    }

    if (record.turn !== this.#state.turn || record.phase !== this.#state.phase) {
      return {
        ok: false,
        error: "INVALID_ACTION: Recorded turn/phase does not match live state.",
      };
    }

    const res = this.submitAction({
      expectedRevision: this.#state.revision,
      role: record.role,
      action: record.action,
    });
    return res.ok ? { ok: true } : { ok: false, error: `${res.code}: ${res.message}` };
  }

  #buildSandboxHostOptions(header: ReplayHeader): LocalGameHostOptions {
    const sandboxHeaderOverrides: Partial<ReplayHeader> = {
      ...(this.#replayHeaderOverrides !== undefined
        ? deepCloneJson(this.#replayHeaderOverrides)
        : {}),
      scenarioId: header.scenarioId,
      rng: deepCloneJson(header.rng),
    };
    return {
      kernel: this.#kernel!,
      catalog: this.#catalog,
      sessionMode: this.#sessionMode,
      humanRole: this.#humanRole,
      undoAllowlist: this.#undoAllowlist,
      ...(this.#expectedDeckMultiset !== undefined
        ? { expectedDeckMultiset: this.#expectedDeckMultiset }
        : {}),
      replayHeader: sandboxHeaderOverrides,
      ...(this.#createGenesisState !== undefined
        ? { createGenesisState: this.#createGenesisState }
        : {}),
    };
  }

  #resolveAuthoritativeGenesis(header: ReplayHeader): {
    readonly state: GameState;
    readonly hash: string;
    readonly hostOptions: LocalGameHostOptions;
  } {
    if (this.#kernel === undefined) {
      throw new ReplayValidationError(
        "INVALID_CONTINUATION",
        "No rules kernel available to establish authoritative genesis state.",
      );
    }
    if (header.campaignId !== this.#initialGenesisState.campaignId) {
      throw new ReplayValidationError(
        "INVALID_CONTINUATION",
        "Imported save campaignId does not match host genesis campaignId.",
      );
    }
    const hostOptions = this.#buildSandboxHostOptions(header);
    if (
      header.scenarioId === this.#initialGenesisState.scenarioId &&
      header.rng.seed === this.#initialGenesisState.rng.seed
    ) {
      return {
        state: deepCloneJson(this.#initialGenesisState),
        hash: this.#initialGenesisHash,
        hostOptions,
      };
    }
    if (this.#createGenesisState !== undefined) {
      let built: GameState;
      try {
        built = deepCloneJson(this.#createGenesisState(header.rng.seed, header.scenarioId));
      } catch (err) {
        throw new ReplayValidationError(
          "INVALID_CONTINUATION",
          `Failed to reconstruct authoritative genesis state: ${err instanceof Error ? err.message : "unknown error"}.`,
        );
      }
      if (
        built.revision !== 0 ||
        built.campaignId !== header.campaignId ||
        built.scenarioId !== header.scenarioId ||
        built.rng.seed !== header.rng.seed
      ) {
        throw new ReplayValidationError(
          "INVALID_CONTINUATION",
          "Reconstructed genesis state does not match imported save header identity.",
        );
      }
      const gHost = new LocalGameHost(built, hostOptions);
      return {
        state: gHost.getStateSnapshot(),
        hash: gHost.getStateHash(),
        hostOptions,
      };
    }
    throw new ReplayValidationError(
      "INVALID_CONTINUATION",
      "Cannot independently establish authoritative genesis state for imported save seed/scenario.",
    );
  }

  #getProjectedHistorySnapshot(): ProjectedRoleHistorySnapshot {
    return {
      projectionVersion: CURRENT_PROJECTION_POLICY_VERSION,
      eventsByRole: {
        insurgent: deepCloneJson(this.#projectedEventsByRole.insurgent),
        hegemony: deepCloneJson(this.#projectedEventsByRole.hegemony),
      },
      beatsByRole: {
        insurgent: deepCloneJson(this.#projectedBeatsByRole.insurgent),
        hegemony: deepCloneJson(this.#projectedBeatsByRole.hegemony),
      },
      projectedEventCount: this.#projectedEventCount,
    };
  }

  #verifyAgainstAuthoritativeGenesis(
    snapshot: AuthoritativeSaveSnapshot,
    candidateState: GameState,
    candidateHashes: Readonly<Record<number, string>>,
  ): void {
    const genesis = this.#resolveAuthoritativeGenesis(snapshot.header);
    if (candidateHashes[0] !== genesis.hash) {
      throw new ReplayValidationError(
        "INVALID_CONTINUATION",
        "Imported save genesis hash (revision 0) does not match authoritative genesis state.",
      );
    }
    const genesisSandbox = new LocalGameHost(deepCloneJson(genesis.state), genesis.hostOptions);
    if (candidateState.revision > 0) {
      const verified = verifyReplay(
        {
          header: snapshot.header,
          actions: candidateState.actionLog,
          stateHashesByRevision: candidateHashes,
        },
        genesisSandbox,
      );
      if (!verified.ok) {
        throw new ReplayValidationError(
          "INVALID_CONTINUATION",
          `Save import deterministic replay verification failed: ${verified.code}: ${verified.message}`,
        );
      }
    }
    if (genesisSandbox.getStateHash() !== snapshot.stateHash) {
      throw new ReplayValidationError(
        "INVALID_CONTINUATION",
        "Authoritative genesis replay state hash does not match imported snapshot.",
      );
    }
    const replaySnap = genesisSandbox.getStateSnapshot();
    if (
      canonicalStringify(replaySnap.eventVisibilityBySeq ?? null) !==
      canonicalStringify(candidateState.eventVisibilityBySeq ?? null)
    ) {
      throw new ReplayValidationError(
        "INVALID_CONTINUATION",
        "Imported eventVisibilityBySeq diverges from deterministic replay.",
      );
    }
    if (
      canonicalStringify(replaySnap.lastKnownByRole ?? null) !==
      canonicalStringify(candidateState.lastKnownByRole ?? null)
    ) {
      throw new ReplayValidationError(
        "INVALID_CONTINUATION",
        "Imported lastKnownByRole diverges from deterministic replay.",
      );
    }
    if (snapshot.projectedHistory !== undefined) {
      const replayedHistory = genesisSandbox.#getProjectedHistorySnapshot();
      for (const r of CANONICAL_ROLE_ORDER) {
        if (
          canonicalStringify(replayedHistory.eventsByRole[r]) !==
          canonicalStringify(snapshot.projectedHistory.eventsByRole[r])
        ) {
          throw new ReplayValidationError(
            "INVALID_CONTINUATION",
            `Imported projectedHistory events for role "${r}" diverge from deterministic replay.`,
          );
        }
        if (
          canonicalStringify(replayedHistory.beatsByRole[r]) !==
          canonicalStringify(snapshot.projectedHistory.beatsByRole[r])
        ) {
          throw new ReplayValidationError(
            "INVALID_CONTINUATION",
            `Imported projectedHistory beats for role "${r}" diverge from deterministic replay.`,
          );
        }
      }
    }
  }

  #reconstructLegacyV2SaveViaGenesis(
    ctx: LegacyEventVisibilityReconstructionContext,
  ): LegacyEventVisibilityReconstructionResult {
    try {
      const genesis = this.#resolveAuthoritativeGenesis(ctx.header);
      const genesisSandbox = new LocalGameHost(deepCloneJson(genesis.state), genesis.hostOptions);
      const stripVis = (st: GameState): GameState => {
        const { eventVisibilityBySeq: _vis, ...rest } = st;
        return rest;
      };
      let capturedCheckpointState: GameState | undefined;
      if (ctx.undoCheckpointRevision === 0) {
        capturedCheckpointState = genesisSandbox.getStateSnapshot();
      }
      const genesisStrippedHash = computeStateHash(stripVis(genesisSandbox.getStateSnapshot()), {
        barrierCommitments: null,
      });
      if (ctx.state.revision > 0 && ctx.stateHashesByRevision?.[0] === undefined) {
        return {
          ok: false,
          message: "Legacy v2 save is missing required revision 0 state hash for replay migration.",
        };
      }
      if (
        ctx.stateHashesByRevision?.[0] !== undefined &&
        ctx.stateHashesByRevision[0] !== genesisStrippedHash &&
        ctx.stateHashesByRevision[0] !== genesis.hash
      ) {
        return {
          ok: false,
          message: "Legacy v2 save revision 0 hash does not match authoritative genesis state.",
        };
      }
      for (const rec of ctx.state.actionLog) {
        const stepRes = genesisSandbox.replayRecordedAction(rec);
        if (!stepRes.ok) {
          return {
            ok: false,
            message: `Legacy v2 save failed replay at revision ${rec.revision}: ${stepRes.error ?? "unknown error"}.`,
          };
        }
        if (ctx.undoCheckpointRevision === rec.revision) {
          capturedCheckpointState = genesisSandbox.getStateSnapshot();
        }
        if (ctx.stateHashesByRevision?.[rec.revision] !== undefined) {
          const stepStrippedHash = computeStateHash(stripVis(genesisSandbox.getStateSnapshot()), {
            barrierCommitments: genesisSandbox.#barrierCommitments,
          });
          if (
            ctx.stateHashesByRevision[rec.revision] !== stepStrippedHash &&
            ctx.stateHashesByRevision[rec.revision] !== genesisSandbox.getStateHash()
          ) {
            return {
              ok: false,
              message: `Legacy v2 save hash mismatch at revision ${rec.revision}.`,
            };
          }
        }
      }
      if (ctx.undoCheckpointState !== undefined) {
        if (capturedCheckpointState === undefined) {
          return {
            ok: false,
            message: "Legacy v2 undo checkpoint revision could not be reconstructed.",
          };
        }
        const normCpRng = restoreRng(ctx.undoCheckpointState.rng);
        const normLegacyCp: GameState = { ...ctx.undoCheckpointState, rng: normCpRng };
        if (
          computeStateHash(stripVis(capturedCheckpointState), { barrierCommitments: null }) !==
          computeStateHash(normLegacyCp, { barrierCommitments: null })
        ) {
          return {
            ok: false,
            message: "Legacy v2 undo checkpoint state diverges from authoritative deterministic replay.",
          };
        }
      }
      const finalReplayState = genesisSandbox.getStateSnapshot();
      const finalStrippedHash = computeStateHash(stripVis(finalReplayState), {
        barrierCommitments: genesisSandbox.#barrierCommitments,
      });
      if (finalStrippedHash !== ctx.stateHash) {
        return {
          ok: false,
          message: "Legacy v2 save final state hash diverges from authoritative deterministic replay.",
        };
      }
      if (
        canonicalStringify(finalReplayState.lastKnownByRole ?? null) !==
        canonicalStringify(ctx.state.lastKnownByRole ?? null)
      ) {
        return {
          ok: false,
          message: "Legacy v2 save lastKnownByRole diverges from deterministic replay.",
        };
      }
      const replayedHistory = genesisSandbox.#getProjectedHistorySnapshot();
      for (const r of CANONICAL_ROLE_ORDER) {
        if (
          canonicalStringify(replayedHistory.eventsByRole[r]) !==
          canonicalStringify(ctx.persistedProjectedHistory.eventsByRole[r])
        ) {
          return {
            ok: false,
            message: `Legacy v2 save projectedHistory events for role "${r}" diverge from deterministic replay.`,
          };
        }
        if (
          canonicalStringify(replayedHistory.beatsByRole[r]) !==
          canonicalStringify(ctx.persistedProjectedHistory.beatsByRole[r])
        ) {
          return {
            ok: false,
            message: `Legacy v2 save projectedHistory beats for role "${r}" diverge from deterministic replay.`,
          };
        }
      }
      return {
        ok: true,
        upgradedState: finalReplayState,
        upgradedStateHash: genesisSandbox.getStateHash(),
        upgradedStateHashesByRevision: genesisSandbox.getStateHashesByRevision(),
        upgradedProjectedHistory: replayedHistory,
        ...(capturedCheckpointState !== undefined
          ? { upgradedCheckpointState: capturedCheckpointState }
          : {}),
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : "Failed to reconstruct legacy v2 event visibility.",
      };
    }
  }

  #verifyUndoCheckpointInSandbox(
    ctx: UndoCheckpointVerificationContext,
  ): { readonly ok: true } | { readonly ok: false; readonly message: string } {
    if (this.#kernel === undefined) {
      return { ok: false, message: "No rules kernel available to verify undo checkpoint." };
    }
    if (this.#sessionMode !== "solo" || ctx.checkpointRole !== this.#humanRole) {
      return { ok: false, message: "Undo checkpoint is not valid for this session mode or role." };
    }
    try {
      const sandbox = new LocalGameHost(deepCloneJson(ctx.checkpointState), {
        kernel: this.#kernel,
        catalog: this.#catalog,
        sessionMode: this.#sessionMode,
        humanRole: this.#humanRole,
        undoAllowlist: this.#undoAllowlist,
        ...(this.#expectedDeckMultiset !== undefined
          ? { expectedDeckMultiset: this.#expectedDeckMultiset }
          : {}),
        ...(this.#replayHeaderOverrides !== undefined
          ? { replayHeader: this.#replayHeaderOverrides }
          : {}),
      });
      const opponentRole: Role = ctx.checkpointRole === "insurgent" ? "hegemony" : "insurgent";
      const beforeOppSig = computeCanonicalViewSignature(sandbox.getObservedState(opponentRole));
      const stepRes = sandbox.replayRecordedAction(ctx.interveningAction);
      if (!stepRes.ok) {
        return {
          ok: false,
          message: `Intervening command failed sandbox replay: ${stepRes.error ?? "unknown error"}.`,
        };
      }
      if (sandbox.getStateHash() !== ctx.importedStateHash) {
        return {
          ok: false,
          message: "Sandbox replay state hash does not match imported snapshot.",
        };
      }
      const afterOppSig = computeCanonicalViewSignature(sandbox.getObservedState(opponentRole));
      if (afterOppSig !== beforeOppSig) {
        return {
          ok: false,
          message: "Undo checkpoint is invalid because opponent projection changed in sandbox replay.",
        };
      }
      const undoStatus = sandbox.getUndoStatusForRole(ctx.checkpointRole);
      if (
        !undoStatus.available ||
        undoStatus.checkpointRevision !== ctx.checkpointViewRevision
      ) {
        return {
          ok: false,
          message: `Undo checkpoint is not reversible per sandbox transaction flags (reason: ${String(undoStatus.blockedReason)}).`,
        };
      }
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        message:
          err instanceof Error
            ? `Undo checkpoint sandbox verification threw: ${err.message}`
            : "Undo checkpoint sandbox verification failed.",
      };
    }
  }

  /**
   * Host-only replay log accessor.
   */
  getActionLog(): readonly RecordedAction[] {
    return deepCloneJson(this.#state.actionLog);
  }

  /**
   * Host-only authoritative state snapshot accessor (for replay verification and diagnostics).
   */
  getStateSnapshot(): GameState {
    return deepCloneJson(this.#state);
  }

  getStateHash(): string {
    return this.#computeCurrentStateHash(
      this.#state,
      this.#barrierCommitments,
    );
  }

  getStateHashesByRevision(): Readonly<Record<number, string>> {
    return { ...this.#stateHashesByRevision };
  }

  getReplayRecord(): ReplayRecord {
    return {
      header: this.getReplayHeader(),
      actions: this.getActionLog(),
      stateHashesByRevision: this.getStateHashesByRevision(),
    };
  }
}
