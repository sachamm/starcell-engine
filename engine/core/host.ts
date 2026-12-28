import { detectionBaseDelta } from "./catalog.js";
import type { RulesKernel } from "../rules/contracts.js";
import type {
  ActionEnvelope,
  ActionErrorCode,
  GameAction,
  RecordedAction,
} from "./actions.js";
import type { UnitTemplateDef } from "./campaign.js";
import { canonicalStringify, deepCloneJson } from "./canonical.js";
import { publicProvinceSummary, type PublicCatalog } from "./catalog.js";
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
import type { EventLogEntry } from "./events.js";
import type { CardId, PromptId, Role, UnitTemplateId } from "./ids.js";
import { checkStateInvariants } from "./invariants.js";
import { LocalPlayerSession, LocalSeatClient, LocalSessionStorageClient } from "./local-client.js";
import {
  buildManifestOrderMaps,
  createObservationDeltaEvent,
  EphemeralHandleTable,
  stripForbiddenV2Keys,
  toObservedStateV2,
  type ManifestOrderMaps,
  type ObservationBatch,
  type ObservationEvent,
  type ObservedStateV2,
} from "./observation.js";
import type {
  ConcedeResult,
  PlayerSession,
  PostMatchDisclosurePayload,
  SessionDecisionSubmission,
  SessionErrorCode,
  SessionResult,
  WireDecisionRequest,
} from "./session.js";
import type { GameOutcome } from "./frames.js";
import {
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
  type AuthoritativeSaveSnapshot,
  type PersistedV2SessionState,
  type ProjectedRoleHistorySnapshot,
  type ReplayHostDriver,
  type SaveValidationExpectations,
  type SeatPromptTokenSnapshot,
} from "./replay.js";
import { createRng, RNG_ALGORITHM, RNG_INITIALIZATION_VERSION } from "./rng.js";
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
import type { GameState } from "./state.js";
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
  | "before_commit";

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

const STATIC_SESSION_ERROR_MESSAGES: Record<SessionErrorCode, string> = {
  INVALID_DECISION_TOKEN: "Decision token is not active for this seat.",
  INVALID_ACTION: "Action is not valid for the current decision.",
  MATCH_TERMINATED: "Match has already ended.",
  ENGINE_FAULT: "Action processing failed.",
};

function makeSessionError(code: SessionErrorCode): SessionResult {
  return {
    ok: false,
    code,
    message: STATIC_SESSION_ERROR_MESSAGES[code],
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
    ...(campaign.galaxy.provinces && { provinces: campaign.galaxy.provinces.map(publicProvinceSummary) }),
    speciesProfiles: deepCloneJson(campaign.galaxy.speciesProfiles),
    sentryFallbacks: deepCloneJson(campaign.galaxy.sentryFallbacks),
    creatures: deepCloneJson(campaign.galaxy.creatures),
    factions: deepCloneJson(campaign.factions.factions),
    ...(scenario && { scenarioOperativeIds: [...new Set([
      ...scenario.startingForces.insurgent.operativeIds, ...scenario.startingForces.hegemony.operativeIds,
      ...(scenario.reserveOperativeIds ?? []),
    ])].sort() }),
    characters: deepCloneJson(campaign.characters),
    units: deepCloneJson(campaign.units),
    missions: deepCloneJson(campaign.missions),
    possessions: deepCloneJson(campaign.possessions.possessions),
    transports: deepCloneJson(campaign.possessions.transports),
    actionCards: deepCloneJson(campaign.events),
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
    ...(scenario?.victoryConditionAst && {
      victoryConditionAst: deepCloneJson(scenario.victoryConditionAst),
      initialLoyaltyByPlanet: Object.fromEntries(campaign.galaxy.systems.flatMap(sys =>
        sys.planets.map(p => [p.id, scenario.planetOverrides?.[p.id]?.loyalty ??
          (scenario.setupMode === "early_uprising" ? p.earlyStart : p.lateStart)]))),
    }),
    ...(scenario?.instantVictory !== undefined
      ? { instantVictory: deepCloneJson(scenario.instantVictory) }
      : {}),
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
  #projectedEventCount = 0;
  readonly #listenersByRole: Record<Role, Set<(update: ViewUpdate<Role>) => void>> = {
    insurgent: new Set(),
    hegemony: new Set(),
  };

  // Phase 3.0 V2 Information Barrier & PlayerSession state
  readonly #v2OrderMaps: ManifestOrderMaps;
  readonly #v2HandleTables: Record<Role, EphemeralHandleTable> = {
    insurgent: new EphemeralHandleTable("insurgent"),
    hegemony: new EphemeralHandleTable("hegemony"),
  };
  #v2EventsByRole: Record<Role, ObservationEvent[]> = {
    insurgent: [],
    hegemony: [],
  };
  #v2LatestSnapshotByRole!: Record<Role, ObservedStateV2>;
  readonly #v2SessionListenersByRole: Record<Role, Set<(batch: ObservationBatch) => void>> = {
    insurgent: new Set(),
    hegemony: new Set(),
  };
  #v2PromptOrdinalsByRole: Record<Role, number> = {
    insurgent: 0,
    hegemony: 0,
  };
  #v2ActiveDecisionTokensByRole: Record<
    Role,
    {
      readonly internalPromptId: PromptId;
      readonly promptOrdinal: number;
      readonly decisionToken: string;
    } | null
  > = {
    insurgent: null,
    hegemony: null,
  };
  #v2TokenCounterByRole: Record<Role, number> = {
    insurgent: 0,
    hegemony: 0,
  };
  #v2ForwardedEventCountByRole: Record<Role, number> = {
    insurgent: 0,
    hegemony: 0,
  };
  #v2DomainSeqToV2SeqByRole: Record<Role, Map<number, number>> = {
    insurgent: new Map(),
    hegemony: new Map(),
  };
  #concessionOutcome: GameOutcome | null = null;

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
    this.#stateHashesByRevision[this.#state.revision] = this.#computeCurrentStateHash(
      this.#state,
      this.#barrierCommitments,
    );
    this.#materializeNewEvents(this.#state);
    this.#v2OrderMaps = buildManifestOrderMaps(this.#catalog);
    this.#initV2Streams();
  }

  #materializeNewEvents(state: GameState): void {
    const events = state.events;
    if (events === undefined || events.length <= this.#projectedEventCount) {
      return;
    }
    const eventOpts = this.#buildEventProjectionOptions(state);
    for (let i = this.#projectedEventCount; i < events.length; i += 1) {
      const evt = events[i]!;
      for (const role of CANONICAL_ROLE_ORDER) {
        if (evt.visibility !== "public" && evt.visibility !== role) {
          continue;
        }
        const localSeq = this.#projectedEventsByRole[role].length + 1;
        this.#globalToLocalSeqByRole[role].set(evt.seq, localSeq);
        const { entry, beat } = materializeSingleEventForRole(
          evt,
          role,
          localSeq,
          this.#globalToLocalSeqByRole[role],
          eventOpts,
        );
        this.#projectedEventsByRole[role].push(entry);
        this.#projectedBeatsByRole[role].push(beat);
      }
    }
    this.#projectedEventCount = events.length;
  }

  #resetAndRestoreProjectedHistory(
    state: GameState,
    persisted?: ProjectedRoleHistorySnapshot,
  ): void {
    this.#projectedEventsByRole = { insurgent: [], hegemony: [] };
    this.#projectedBeatsByRole = { insurgent: [], hegemony: [] };
    this.#globalToLocalSeqByRole = { insurgent: new Map(), hegemony: new Map() };
    this.#projectedEventCount = 0;

    if (persisted !== undefined) {
      this.#projectedEventsByRole = {
        insurgent: deepCloneJson([...persisted.eventsByRole.insurgent]),
        hegemony: deepCloneJson([...persisted.eventsByRole.hegemony]),
      };
      this.#projectedBeatsByRole = {
        insurgent: deepCloneJson([...persisted.beatsByRole.insurgent]),
        hegemony: deepCloneJson([...persisted.beatsByRole.hegemony]),
      };
      this.#projectedEventCount = persisted.projectedEventCount;
      // Rebuild global-to-local seq map for the already-projected prefix so future causalParentSeq links resolve.
      const events = state.events ?? [];
      for (const role of CANONICAL_ROLE_ORDER) {
        let localSeq = 0;
        for (let i = 0; i < this.#projectedEventCount && i < events.length; i += 1) {
          const evt = events[i]!;
          if (evt.visibility === "public" || evt.visibility === role) {
            localSeq += 1;
            this.#globalToLocalSeqByRole[role].set(evt.seq, localSeq);
          }
        }
      }
      return;
    }
    this.#materializeNewEvents(state);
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
        nextSeqByRole[role] += 1;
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
      ...(state.revealGrants !== undefined ? { revealGrants: state.revealGrants } : {}),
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

    return {
      ruleset: this.#getRulesetConfig(),
      unitTemplatesById: this.#unitTemplatesById,
      ...(committedRoles !== undefined ? { barrierCommittedRoles: committedRoles } : {}),
      ...(seatToken !== undefined ? { seatPromptToken: seatToken } : {}),
      undoStatus,
    };
  }

  #projectFor(
    state: GameState,
    role: Role,
    barrier: BarrierCommitments | null,
    undoState: SerializedUndoState,
    promptTokens: SeatPromptTokenSnapshot = this.#promptTokens,
  ): ObservedState {
    if (!isPhase1State(state, this.#kernel !== undefined)) {
      return projectStateForSide(state, role);
    }
    return projectStateForSide(
      state,
      role,
      this.#buildProjectionOptions(state, role, barrier, undoState, promptTokens),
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
      view: { role, revision: this.getViewRevision(role) },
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
      const run = runScheduler(working, this.#kernel);
      if (!run.ok) {
        return { ok: false, code: "ENGINE_FAULT", message: STATIC_ERROR_MESSAGES.ENGINE_FAULT };
      }
      const nextStateBase = run.state;
      const inv = checkStateInvariants(nextStateBase, {
        ...(this.#expectedDeckMultiset !== undefined
          ? { expectedDeckMultiset: this.#expectedDeckMultiset }
          : {}),
      });
      if (!inv.ok) {
        return { ok: false, code: "ENGINE_FAULT", message: STATIC_ERROR_MESSAGES.ENGINE_FAULT };
      }

      const prevRevs = this.#state.viewRevisions ?? { insurgent: 0, hegemony: 0 };
      const changedRoles: Role[] = [];
      const nextRevs = { insurgent: prevRevs.insurgent, hegemony: prevRevs.hegemony };
      const nextPromptTokens = this.#syncPromptTokens(this.#promptTokens, nextStateBase, null);

      for (const role of CANONICAL_ROLE_ORDER) {
        const nextObs = this.#projectFor(nextStateBase, role, null, this.#undoState, nextPromptTokens);
        const nextSig = computeCanonicalViewSignature(nextObs);
        if (nextSig !== beforeViewSig[role]) {
          nextRevs[role] += 1;
          changedRoles.push(role);
        }
      }

      const committed: GameState = {
        ...nextStateBase,
        viewRevisions: nextRevs,
      };
      this.#state = committed;
      this.#barrierCommitments = null;
      this.#promptTokens = nextPromptTokens;
      this.#stateHashesByRevision[committed.revision] = this.#computeCurrentStateHash(
        committed,
        null,
      );
      this.#materializeNewEvents(committed);

      this.#notifyRoles(changedRoles, beforeEventCursors);
      this.#syncV2Streams(CANONICAL_ROLE_ORDER);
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

    // 1. Authorize role & viewRevision
    if (cmd.expectedView.role !== role) {
      return makeSeatError("UNEXPECTED_ROLE");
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
          const run = runScheduler(workingState, this.#kernel, {
            kind: "simultaneous",
            actions: canonicalActions,
          });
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
        const run = runScheduler(workingState, this.#kernel, {
          kind: "action",
          role,
          action: clonedAction,
        });
        if (!run.ok) {
          return makeSeatError("ENGINE_FAULT");
        }
        workingState = run.state;
        transactionFlags = run.undoFlags;
      }

      this.#onFaultTestHook?.("after_scheduler", workingState);

      // 6. Authoritative revision increment (+1) & command log append
      const nextRevision = beforeState.revision + 1;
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
      const inv = checkStateInvariants(workingState, {
        ...(this.#expectedDeckMultiset !== undefined
          ? { expectedDeckMultiset: this.#expectedDeckMultiset }
          : {}),
      });
      if (!inv.ok) {
        return makeSeatError("ENGINE_FAULT");
      }

      this.#onFaultTestHook?.("after_invariants", workingState);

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
          nextViewRevs[r] += 1;
          changedRoles.push(r);
        }
      }

      const committedState: GameState = {
        ...workingState,
        viewRevisions: nextViewRevs,
      };

      this.#onFaultTestHook?.("before_commit", committedState);

      // 10. Atomic commit
      const committedHash = this.#computeCurrentStateHash(
        committedState,
        workingBarrier,
      );
      this.#state = committedState;
      this.#barrierCommitments = workingBarrier;
      this.#undoState = nextUndoState;
      this.#promptTokens = nextPromptTokens;
      this.#stateHashesByRevision[committedState.revision] = committedHash;
      this.#materializeNewEvents(committedState);

      // 11. Post-commit notifications ONLY for seats whose viewRevision changed.
      //     Listener errors are isolated and NEVER roll back the commit.
      const beatsByRole = this.#notifyRoles(changedRoles, beforeEventCursors);
      this.#syncV2Streams(CANONICAL_ROLE_ORDER);

      const resultObserved = this.getObservedState(role);
      const resultBeats = beatsByRole[role];

      return {
        ok: true,
        view: { role, revision: this.getViewRevision(role) },
        observed: resultObserved,
        beats: resultBeats,
      };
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
    if (this.#getAuthoritativeOutcome() !== null) {
      return makeSeatError("INVALID_ACTION");
    }
    if (expected.role !== role) {
      return makeSeatError("UNEXPECTED_ROLE");
    }
    const currentViewRev = this.getViewRevision(role);
    if (expected.revision !== currentViewRev) {
      return makeSeatError("STALE_REVISION");
    }
    if (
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

      const inv = checkStateInvariants(undoneState, {
        ...(this.#expectedDeckMultiset !== undefined
          ? { expectedDeckMultiset: this.#expectedDeckMultiset }
          : {}),
      });
      if (!inv.ok) {
        return makeSeatError("ENGINE_FAULT");
      }

      const nextPromptTokens = this.#syncPromptTokens(this.#promptTokens, undoneState, null);
      const committedHash = this.#computeCurrentStateHash(
        undoneState,
        null,
      );
      this.#state = undoneState;
      this.#barrierCommitments = null;
      this.#undoState = nextUndoState;
      this.#promptTokens = nextPromptTokens;
      this.#stateHashesByRevision[undoneState.revision] = committedHash;
      this.#materializeNewEvents(undoneState);

      // Only the undoing seat's viewRevision changed.
      const beatsByRole = this.#notifyRoles([role], beforeEventCursors);
      this.#syncV2Streams([role]);

      return {
        ok: true,
        view: { role, revision: this.getViewRevision(role) },
        observed: this.getObservedState(role),
        beats: beatsByRole[role],
      };
    } catch {
      return makeSeatError("ENGINE_FAULT");
    }
  }

  #notifyRoles(
    changedRoles: readonly Role[],
    beforeEventCursors: Readonly<Record<Role, number>>,
  ): Record<Role, readonly ViewUpdate<Role>["beats"][number][]> {
    const beatsByRole: Record<Role, readonly ViewUpdate<Role>["beats"][number][]> = {
      insurgent: deepCloneJson(
        this.#projectedBeatsByRole.insurgent.filter((b) => b.seq > beforeEventCursors.insurgent),
      ),
      hegemony: deepCloneJson(
        this.#projectedBeatsByRole.hegemony.filter((b) => b.seq > beforeEventCursors.hegemony),
      ),
    };

    for (const r of changedRoles) {
      const listeners = this.#listenersByRole[r];
      if (listeners.size === 0) {
        continue;
      }
      const update: ViewUpdate<Role> = {
        view: { role: r, revision: this.getViewRevision(r) },
        observed: this.getObservedState(r),
        beats: beatsByRole[r],
      };
      for (const listener of [...listeners]) {
        try {
          listener(deepCloneJson(update));
        } catch {
          // Post-commit listener faults never roll back authoritative state.
        }
      }
    }

    return beatsByRole;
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
      v2SessionState: {
        eventsByRole: {
          insurgent: deepCloneJson(this.#v2EventsByRole.insurgent),
          hegemony: deepCloneJson(this.#v2EventsByRole.hegemony),
        },
        latestSnapshotByRole: {
          insurgent: deepCloneJson(this.#v2LatestSnapshotByRole.insurgent),
          hegemony: deepCloneJson(this.#v2LatestSnapshotByRole.hegemony),
        },
        handleTablesByRole: {
          insurgent: this.#v2HandleTables.insurgent.serialize(),
          hegemony: this.#v2HandleTables.hegemony.serialize(),
        },
        promptOrdinalsByRole: {
          insurgent: this.#v2PromptOrdinalsByRole.insurgent,
          hegemony: this.#v2PromptOrdinalsByRole.hegemony,
        },
        activeDecisionTokensByRole: {
          insurgent:
            this.#v2ActiveDecisionTokensByRole.insurgent !== null
              ? { ...this.#v2ActiveDecisionTokensByRole.insurgent }
              : null,
          hegemony:
            this.#v2ActiveDecisionTokensByRole.hegemony !== null
              ? { ...this.#v2ActiveDecisionTokensByRole.hegemony }
              : null,
        },
        tokenCounterByRole: {
          insurgent: this.#v2TokenCounterByRole.insurgent,
          hegemony: this.#v2TokenCounterByRole.hegemony,
        },
        forwardedEventCountByRole: {
          insurgent: this.#v2ForwardedEventCountByRole.insurgent,
          hegemony: this.#v2ForwardedEventCountByRole.hegemony,
        },
        concessionOutcome:
          this.#concessionOutcome !== null ? deepCloneJson(this.#concessionOutcome) : null,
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
    const expectations: SaveValidationExpectations = customExpectations ?? {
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

    // Stage optional V2 session continuation BEFORE mutating ANY live host field (5068396446).
    const stagedV2 =
      snapshot.v2SessionState !== undefined
        ? this.#stageV2SessionState(snapshot.v2SessionState)
        : null;

    // Stage BOTH role projections and canonical signatures before mutating ANY live host field!
    for (const role of CANONICAL_ROLE_ORDER) {
      const stagedObs = this.#projectFor(
        candidateState,
        role,
        candidateBarrier,
        candidateUndo,
        candidatePromptTokens,
      );
      computeCanonicalViewSignature(stagedObs);
    }

    const beforeEventCursors: Record<Role, number> = {
      insurgent: countVisibleEventsForRole(candidateState.events, "insurgent"),
      hegemony: countVisibleEventsForRole(candidateState.events, "hegemony"),
    };

    // Atomic swap only after full validation and staging succeed.
    this.#state = candidateState;
    this.#barrierCommitments = candidateBarrier;
    this.#undoState = candidateUndo;
    this.#promptTokens = candidatePromptTokens;
    this.#agentContinuation = candidateAgentContinuation;
    this.#stateHashesByRevision = candidateHashes;
    this.#resetAndRestoreProjectedHistory(candidateState, snapshot.projectedHistory);

    if (stagedV2 !== null) {
      this.#v2EventsByRole = stagedV2.eventsByRole;
      this.#v2LatestSnapshotByRole = stagedV2.latestSnapshotByRole;
      this.#v2HandleTables.insurgent = stagedV2.handleTablesByRole.insurgent;
      this.#v2HandleTables.hegemony = stagedV2.handleTablesByRole.hegemony;
      this.#v2PromptOrdinalsByRole = stagedV2.promptOrdinalsByRole;
      this.#v2ActiveDecisionTokensByRole = stagedV2.activeDecisionTokensByRole;
      this.#v2TokenCounterByRole = stagedV2.tokenCounterByRole;
      this.#v2ForwardedEventCountByRole = stagedV2.forwardedEventCountByRole;
      // Forwarded domain events have a summary and actorRole. Snapshot and
      // delta events interleave with them but do not consume a domain sequence.
      for (const role of CANONICAL_ROLE_ORDER) {
        const mapping = new Map<number, number>();
        const projected = this.#projectedEventsByRole[role];
        for (const event of stagedV2.eventsByRole[role]) {
          if (mapping.size >= stagedV2.forwardedEventCountByRole[role]) break;
          if (!Object.hasOwn(event.body, "actorRole") || !Object.hasOwn(event.body, "summary")) continue;
          const entry = projected[mapping.size];
          if (entry) mapping.set(entry.seq, event.seq);
        }
        this.#v2DomainSeqToV2SeqByRole[role] = mapping;
      }
      this.#concessionOutcome = stagedV2.concessionOutcome;
      this.#notifyRoles(CANONICAL_ROLE_ORDER, beforeEventCursors);
      // Notify V2 session subscribers for BOTH roles with the restored batch (5068566668).
      for (const role of CANONICAL_ROLE_ORDER) {
        const listeners = this.#v2SessionListenersByRole[role];
        if (listeners.size === 0) continue;
        const restoredBatch = this.getObservationBatch(role, 0);
        for (const listener of [...listeners]) {
          try {
            listener(deepCloneJson(restoredBatch));
          } catch {
            // Post-commit listener errors never roll back authoritative state.
          }
        }
      }
    } else {
      this.#concessionOutcome = null;
      this.#notifyRoles(CANONICAL_ROLE_ORDER, beforeEventCursors);
      this.#syncV2Streams(CANONICAL_ROLE_ORDER);
    }
  }

  #stageV2SessionState(raw: PersistedV2SessionState): {
    readonly eventsByRole: Record<Role, ObservationEvent[]>;
    readonly latestSnapshotByRole: Record<Role, ObservedStateV2>;
    readonly handleTablesByRole: Record<Role, EphemeralHandleTable>;
    readonly promptOrdinalsByRole: Record<Role, number>;
    readonly activeDecisionTokensByRole: Record<
      Role,
      {
        readonly internalPromptId: PromptId;
        readonly promptOrdinal: number;
        readonly decisionToken: string;
      } | null
    >;
    readonly tokenCounterByRole: Record<Role, number>;
    readonly forwardedEventCountByRole: Record<Role, number>;
    readonly concessionOutcome: GameOutcome | null;
  } {
    const isPlain = (v: unknown): v is Record<string, unknown> =>
      v !== null && typeof v === "object" && !Array.isArray(v);
    const fail = (msg: string): never => {
      throw new ReplayValidationError("INVALID_CONTINUATION", msg);
    };

    if (!isPlain(raw)) {
      fail("v2SessionState must be a plain object.");
    }
    const r = raw as unknown as Record<string, unknown>;
    if (
      !isPlain(r["eventsByRole"]) ||
      !isPlain(r["latestSnapshotByRole"]) ||
      !isPlain(r["handleTablesByRole"]) ||
      !isPlain(r["promptOrdinalsByRole"]) ||
      !isPlain(r["activeDecisionTokensByRole"]) ||
      !isPlain(r["tokenCounterByRole"]) ||
      !isPlain(r["forwardedEventCountByRole"])
    ) {
      fail("v2SessionState is missing required fields.");
    }

    const eventsByRole = {} as Record<Role, ObservationEvent[]>;
    const latestSnapshotByRole = {} as Record<Role, ObservedStateV2>;
    const handleTablesByRole = {} as Record<Role, EphemeralHandleTable>;
    const promptOrdinalsByRole = {} as Record<Role, number>;
    const tokenCounterByRole = {} as Record<Role, number>;
    const forwardedEventCountByRole = {} as Record<Role, number>;
    const activeDecisionTokensByRole = {} as Record<
      Role,
      {
        readonly internalPromptId: PromptId;
        readonly promptOrdinal: number;
        readonly decisionToken: string;
      } | null
    >;

    for (const role of CANONICAL_ROLE_ORDER) {
      const evts = (r["eventsByRole"] as Record<string, unknown>)[role];
      if (!Array.isArray(evts)) {
        throw new ReplayValidationError(
          "INVALID_CONTINUATION",
          `v2SessionState.eventsByRole.${role} must be an array.`,
        );
      }
      for (const e of evts) {
        if (
          !isPlain(e) ||
          typeof e["seq"] !== "number" ||
          typeof e["turn"] !== "number" ||
          typeof e["phase"] !== "string" ||
          typeof e["kind"] !== "string" ||
          !isPlain(e["body"])
        ) {
          fail(`Malformed ObservationEvent in v2SessionState.eventsByRole.${role}.`);
        }
      }
      eventsByRole[role] = deepCloneJson(evts as ObservationEvent[]);

      const snap = (r["latestSnapshotByRole"] as Record<string, unknown>)[role];
      if (
        !isPlain(snap) ||
        snap["viewerRole"] !== role ||
        typeof snap["obsSeq"] !== "number" ||
        !Number.isInteger(snap["obsSeq"]) ||
        snap["obsSeq"] < 0 ||
        typeof snap["campaignId"] !== "string" ||
        typeof snap["scenarioId"] !== "string" ||
        !Array.isArray(snap["planets"])
      ) {
        fail(`Malformed latestSnapshotByRole.${role} in v2SessionState.`);
      }
      latestSnapshotByRole[role] = deepCloneJson(snap as unknown as ObservedStateV2);

      const ht = (r["handleTablesByRole"] as Record<string, unknown>)[role];
      if (
        !isPlain(ht) ||
        ht["role"] !== role ||
        typeof ht["nextHandleOrdinal"] !== "number" ||
        !Number.isInteger(ht["nextHandleOrdinal"]) ||
        ht["nextHandleOrdinal"] < 1 ||
        !isPlain(ht["activeByKey"])
      ) {
        fail(`Malformed handleTablesByRole.${role} in v2SessionState.`);
      }
      handleTablesByRole[role] = EphemeralHandleTable.restore(
        ht as unknown as Parameters<typeof EphemeralHandleTable.restore>[0],
      );

      const ord = (r["promptOrdinalsByRole"] as Record<string, unknown>)[role];
      if (typeof ord !== "number" || !Number.isInteger(ord) || ord < 0) {
        throw new ReplayValidationError(
          "INVALID_CONTINUATION",
          `Invalid promptOrdinalsByRole.${role} in v2SessionState.`,
        );
      }
      promptOrdinalsByRole[role] = ord;

      const tCtr = (r["tokenCounterByRole"] as Record<string, unknown>)[role];
      if (typeof tCtr !== "number" || !Number.isInteger(tCtr) || tCtr < 0) {
        throw new ReplayValidationError(
          "INVALID_CONTINUATION",
          `Invalid tokenCounterByRole.${role} in v2SessionState.`,
        );
      }
      tokenCounterByRole[role] = tCtr;

      const fwdCtr = (r["forwardedEventCountByRole"] as Record<string, unknown>)[role];
      if (typeof fwdCtr !== "number" || !Number.isInteger(fwdCtr) || fwdCtr < 0) {
        throw new ReplayValidationError(
          "INVALID_CONTINUATION",
          `Invalid forwardedEventCountByRole.${role} in v2SessionState.`,
        );
      }
      forwardedEventCountByRole[role] = fwdCtr;

      const tok = (r["activeDecisionTokensByRole"] as Record<string, unknown>)[role];
      if (tok === null) {
        activeDecisionTokensByRole[role] = null;
      } else if (
        isPlain(tok) &&
        typeof tok["internalPromptId"] === "string" &&
        typeof tok["promptOrdinal"] === "number" &&
        typeof tok["decisionToken"] === "string"
      ) {
        activeDecisionTokensByRole[role] = {
          internalPromptId: tok["internalPromptId"],
          promptOrdinal: tok["promptOrdinal"],
          decisionToken: tok["decisionToken"],
        };
      } else {
        fail(`Malformed activeDecisionTokensByRole.${role} in v2SessionState.`);
      }
    }

    const rawConc = r["concessionOutcome"];
    let concessionOutcome: GameOutcome | null = null;
    if (rawConc !== null && rawConc !== undefined) {
      if (
        !isPlain(rawConc) ||
        (rawConc["winner"] !== "insurgent" && rawConc["winner"] !== "hegemony") ||
        typeof rawConc["reason"] !== "string" ||
        typeof rawConc["turn"] !== "number"
      ) {
        fail("Malformed concessionOutcome in v2SessionState.");
      }
      concessionOutcome = deepCloneJson(rawConc as unknown as GameOutcome);
    }

    return {
      eventsByRole,
      latestSnapshotByRole,
      handleTablesByRole,
      promptOrdinalsByRole,
      activeDecisionTokensByRole,
      tokenCounterByRole,
      forwardedEventCountByRole,
      concessionOutcome,
    };
  }

  /**
   * Phase 0 compatibility `GameHost.submitAction` implementation.
   */
  submitAction(envelope: ActionEnvelope): SubmitActionResult {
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
    this.#promptTokens = this.#syncPromptTokens(this.#promptTokens, nextState, null);
    this.#syncV2Streams(CANONICAL_ROLE_ORDER);
    return {
      ok: true,
      revision: this.#state.revision,
      observed: this.getObservedState(envelope.role),
    };
  }

  /**
   * Replays a single `RecordedAction` deterministically (used by `verifyReplay`).
   * In Phase 1 kernel mode, rejects incomplete/malformed command records with no legacy fallback (R1-P2-10).
   */
  replayRecordedAction(record: RecordedAction): { readonly ok: boolean; readonly error?: string } {
    if (
      record === null ||
      typeof record !== "object" ||
      (record.role !== "insurgent" && record.role !== "hegemony") ||
      record.action === null ||
      typeof record.action !== "object" ||
      typeof record.action.type !== "string"
    ) {
      return {
        ok: false,
        error: "INVALID_ACTION: Malformed replay command record.",
      };
    }

    if (record.action.type === "system.undo") {
      const viewRev = this.getViewRevision(record.role);
      const res = this.undoForRole(record.role, { role: record.role, revision: viewRev });
      return res.ok ? { ok: true } : { ok: false, error: `${res.code}: ${res.message}` };
    }

    if (record.action.type === "session.concede") {
      const res = this.concede(record.role);
      return res.ok ? { ok: true } : { ok: false, error: `${res.code}: ${res.message}` };
    }

    if (this.#kernel !== undefined) {
      if (
        record.gameAction === undefined ||
        record.gameAction === null ||
        typeof record.gameAction !== "object" ||
        typeof record.gameAction.kind !== "string" ||
        record.gameAction.payload === null ||
        typeof record.gameAction.payload !== "object" ||
        Array.isArray(record.gameAction.payload) ||
        typeof record.promptId !== "string" ||
        record.promptId.length === 0
      ) {
        return {
          ok: false,
          error: "INVALID_ACTION: Incomplete or malformed Phase 1 replay command record.",
        };
      }
      if (record.action.type !== record.gameAction.kind) {
        return {
          ok: false,
          error: "INVALID_ACTION: Recorded action.type does not match gameAction.kind.",
        };
      }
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
        expectedView: { role: record.role, revision: viewRev },
        promptId: activeToken.publicToken,
        action: record.gameAction,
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

  // -------------------------------------------------------------------------
  // Phase 3.0 V2 Information Barrier, ObservationBatch & PlayerSession API
  // -------------------------------------------------------------------------

  #issueOpaqueDecisionToken(role: Role): string {
    this.#v2TokenCounterByRole[role] += 1;
    const seatCounter = this.#v2TokenCounterByRole[role];
    // Strictly seat-local opaque token independent of peer prompts, hidden state,
    // authoritative revision, and matchSeed (5068456338).
    const prefix = role === "insurgent" ? "dt_i" : "dt_h";
    const roleSalt = role === "insurgent" ? 0x5bf03635 : 0x6c8e9cf5;
    const mixed = ((seatCounter * 0x9e3779b1) ^ roleSalt) >>> 0;
    return `${prefix}_${seatCounter}_${mixed.toString(16).padStart(8, "0")}`;
  }

  #syncV2DecisionTokens(): void {
    for (const role of CANONICAL_ROLE_ORDER) {
      const internalId = this.#getActiveInternalPromptId(
        this.#state,
        role,
        this.#barrierCommitments,
      );
      if (internalId === null || this.#getAuthoritativeOutcome() !== null) {
        this.#v2ActiveDecisionTokensByRole[role] = null;
      } else if (this.#v2ActiveDecisionTokensByRole[role]?.internalPromptId !== internalId) {
        this.#v2PromptOrdinalsByRole[role] += 1;
        this.#v2ActiveDecisionTokensByRole[role] = {
          internalPromptId: internalId,
          promptOrdinal: this.#v2PromptOrdinalsByRole[role],
          decisionToken: this.#issueOpaqueDecisionToken(role),
        };
      }
    }
  }

  #getAuthoritativeOutcome(): GameOutcome | null {
    return this.#concessionOutcome ?? this.#state.board?.outcome ?? null;
  }

  #projectV2Snapshot(role: Role, obsSeq: number): ObservedStateV2 {
    const legacy = this.getObservedState(role);
    const ruleset = this.#getRulesetConfig();
    const wireReq = this.getWireDecisionRequest(role);
    const outcome = this.#getAuthoritativeOutcome();
    const eliminatedOperativesByRole =
      this.#state.board !== undefined
        ? Object.values(this.#state.board.operatives).reduce(
            (acc, op) => {
              if (op.lane === "eliminated") {
                acc[op.role] += 1;
              }
              return acc;
            },
            { insurgent: 0, hegemony: 0 },
          )
        : undefined;
    const movedUnitIds =
      this.#state.board !== undefined
        ? Object.values(this.#state.board.units)
            .filter((u) => u.role === role && u.status === "on_map" && u.movedThisSegment)
            .map((u) => u.id)
        : undefined;
    const movedOperativeIds = Object.values(this.#state.board?.operatives ?? {})
      .filter(op => op.role === role && op.movedThisSegment)
      .map(op => op.id);
    const mission = this.#state.frameStack?.find(frame =>
      frame.kind === "mission_environ" && frame.phasingRole === role);
    const losses = wireReq?.kind === "loss.allocate" ? this.#state.frameStack?.find(frame =>
      frame.kind === "loss_allocation" && frame.context === "military_combat" &&
      frame.environId === wireReq.context["environId"]) : undefined;
    const interrupted = mission?.kind === "mission_environ" && (wireReq?.kind.startsWith("opcombat.") ||
      wireReq?.kind === "search.respond" || wireReq?.context["triggerKey"] === "combat:round_gt_1")
      ? this.#state.frameStack?.find(frame => frame.kind === "mission_card" &&
          frame.environId === mission.environId && frame.letterCursor === 0) : undefined;
    const fire = wireReq?.kind === "base.fire" || wireReq?.kind === "loss.allocateTransit"
      ? this.#state.frameStack?.find(f => f.kind === "defense_fire") : undefined;
    const detection = wireReq?.kind === "base.detect" ? this.#state.frameStack?.find(f => f.kind === "detection") : undefined;
    const move = (fire || detection) && this.#state.frameStack?.find(f => f.kind === "movement");
    const board = this.#state.board;
    const flags = mission?.kind === "mission_environ" ? board?.environs[mission.environId]?.missionPhaseFlags : undefined;
    const optionFrame = (wireReq?.kind === "event.chooseOption" || wireReq?.kind === "missions.chooseTarget") ? this.#state.frameStack?.at(-1) : undefined;
    const optionGroup = (wireReq?.kind === "event.chooseOption" || wireReq?.kind === "missions.chooseTarget") && typeof wireReq.context["groupId"] === "string"
      ? this.#state.board?.missionGroups[wireReq.context["groupId"]] : undefined;
    const searchFrame = wireReq?.kind === "search.respond" || wireReq?.kind === "search.declare" ? this.#state.frameStack?.at(-1) : undefined;
    const itemFrame = wireReq?.kind === "item.respond" || wireReq?.kind === "combat.nameLeader"
      ? this.#state.frameStack?.at(-1) : undefined;
    const spawn = this.#state.frameStack?.find(f => f.kind === "rebellion_spawn");
    const sequence = this.#state.frameStack?.find(f => f.kind === "rebellion_combat_sequence");
    const baseV2 = toObservedStateV2(legacy, {
      rebellion: wireReq && sequence?.kind === "rebellion_combat_sequence" ? {
        planetId: sequence.planetId, placements: [],
        battles: sequence.eligibleCombatEnvironIds.filter(id => !sequence.completedEnvironIds.includes(id)),
        inCombat: wireReq.kind !== "rebellion.attack",
      } : wireReq?.kind === "rebellion.purchase" && spawn?.kind === "rebellion_spawn" ? {
        planetId: spawn.planetId, battles: spawn.placedCombatEnvironIds,
        placements: spawn.remainingPlacementEnvironIds.map(environId => ({
          environId, availableFp: spawn.fpByEnviron?.[environId] ?? 0,
        })),
      } : null,
      searchResponseContext: wireReq?.kind === "search.respond" ? {
        ...wireReq.context,
        ...(searchFrame?.kind === "search" && { targetGroupId: searchFrame.targetGroupId }),
      } : null,
      setupPool: wireReq?.kind === "setup.placeForces" && board ? Object.values(board.units)
        .filter(u => u.role === role && u.status === "pool").map(({ id, templateId }) => ({ id, templateId })) : [],
      consumedSearcherIds: wireReq?.kind === "search.declare" && Array.isArray(wireReq.context["consumedSearcherIds"])
        ? wireReq.context["consumedSearcherIds"] : [],
      resolvedSearchKeys: searchFrame?.kind === "search"
        ? searchFrame.chosenOrder.slice(0, wireReq?.kind === "search.respond" ? -1 : undefined).map(type => searchFrame.targetEnvironId + "::" + type) : [],
      transit: detection && move && board ? {
        planetId: detection.planetId, destinationEnvironId: move.destinationEnvironId, cohortCount: 0,
        detection: { leg: detection.leg, pilotId: detection.pilotId, transportId: detection.transportId,
          effectivePdbDelta: detectionBaseDelta(this.#catalog.possessions, detection.declaredItemIds.filter(id =>
            board.possessions[id]?.zone === "owned")),
          damaged: detection.accumulatedDamage > 0 },
        passengers: detection.survivorIds.flatMap(id => {
          const op = board.operatives[id];
          if (!op || op.lane !== "in_transit") return [];
          return [{ id, role: op.role, environId: move.destinationEnvironId, lane: "mission_stack" as const,
            wounds: op.wounds, detected: op.detected, actedThisTurn: op.actedThisTurn,
            disabledThisPhase: op.disabledThisPhase, transportId: op.transportId, guardedById: null,
            ownedPossessionIds: null, possessionCount: null }];
        }),
      } : fire && board ? {
        planetId: fire.planetId, destinationEnvironId: fire.destinationEnvironId,
        cohortCount: fire.frozenCohortUnitIds.length,
        ...(role === fire.targetRole && {
          units: fire.frozenCohortUnitIds.map(id => ({ id, templateId: board.units[id]!.templateId })),
          passengers: (move?.passengerIds ?? []).flatMap(id => {
            const op = board.operatives[id];
            if (!op || op.role !== role || op.lane !== "in_transit") return [];
            const ownedPossessionIds = Object.values(board.possessions).filter(p =>
              p.zone === "owned" && p.ownerOperativeId === id).map(p => p.id).sort();
            return [{ id, role, environId: fire.destinationEnvironId, lane: "military_stack" as const,
              wounds: op.wounds, detected: op.detected, actedThisTurn: op.actedThisTurn,
              disabledThisPhase: op.disabledThisPhase, transportId: op.transportId, guardedById: op.guardedById,
              ownedPossessionIds, possessionCount: ownedPossessionIds.length }];
          }),
        }),
      } : null,
      // Both ceilings are public in military_combat.rolled. Never copy the peer's selection.
      lossContext: losses?.kind === "loss_allocation" && wireReq
        ? { ...wireReq.context, opposingLossCeiling: losses.lossCeiling[role === "insurgent" ? "hegemony" : "insurgent"] }
        : wireReq?.kind === "loss.allocate" || wireReq?.kind === "loss.allocateTransit" ? wireReq.context : null,
      optionContext: (wireReq?.kind === "event.chooseOption" || wireReq?.kind === "missions.chooseTarget") ? {
        ...wireReq.context,
        ...(optionGroup?.role === role && { missionCode: optionGroup.missionCode,
          accumulatedLetters: optionGroup.accumulatedLetters, memberIds: [...optionGroup.memberIds],
          isCamp: optionGroup.isCamp }),
        ...(optionFrame?.kind === "mission_card" && mission && optionFrame.eventCursor === 1 && {
          remainingGroupIds: optionFrame.frozenMatchingGroupIds?.slice(optionFrame.letterCursor + 1) ?? [],
        }),
      } : null,
      rewardContext: wireReq?.kind === "setup.assignPossessions" ? wireReq.context :
        wireReq?.kind === "setup.placeForces" && role === "insurgent" && board ? {
          possessionIds: this.#kernel?.context.campaign.scenarios.find(s => s.id === this.#state.scenarioId)
            ?.startingForces.insurgent.possessionIds.filter(id => board.possessions[id]?.zone === "deck") ?? [],
        } : wireReq?.kind === "turn.replaceTransport" && board ? {
        ...wireReq.context,
        replacementTransportIds: this.#catalog.transports.filter(t => t.reusableReplacementPool &&
          board.transports[t.id]?.role === "hegemony" && board.transports[t.id]?.zone === "deck").map(t => t.id).sort(),
      } : wireReq?.kind === "reward.assign" ? wireReq.context : null,
      leaderContext: wireReq?.kind === "combat.nameLeader" ? {
        ...wireReq.context,
        ...(itemFrame?.kind === "military_combat" && { attackerLeaderId: itemFrame.attackerLeaderId }),
      } : null,
      itemResponseContext: wireReq?.kind === "item.respond" ? {
        ...wireReq.context,
        ...(itemFrame?.kind === "military_combat" && { attackerRole: itemFrame.attackerRole,
          attackerLeaderId: itemFrame.attackerLeaderId, defenderLeaderId: itemFrame.defenderLeaderId }),
        ...(itemFrame?.kind === "operative_combat" && {
          round: itemFrame.round, mode: itemFrame.weaponMode, objective: itemFrame.objective,
          source: itemFrame.source, defenderIds: itemFrame.defenderIds,
          ...(itemFrame.source === "operatives" && { attackerIds: itemFrame.attackerIds }),
          creatureId: itemFrame.modifiers["creatureId"] ?? null, speciesId: itemFrame.modifiers["speciesId"] ?? null,
          creatureWounds: itemFrame.modifiers["creatureWounds"] ?? 0, combatCaptiveIds: itemFrame.combatCaptiveIds,
        }),
        ...(itemFrame?.kind === "mission_card" && { completingLetter: itemFrame.eventCursor === 1 }),
      } : null,
      movedOperativeIds,
      prisonerContext: wireReq?.kind === "custody.reassignTransport" ? {
        ...wireReq.context,
        transportDamaged: !!board?.transports[String(wireReq.context["transportId"])]?.damaged,
      } : wireReq?.kind === "ops.prisoners" || wireReq?.kind === "custody.assignGuard" ? wireReq.context : null,
      bonusOrderContext: wireReq?.kind === "missions.bonusOrder" ? wireReq.context : null,
      campSweepContext: wireReq?.kind === "camp.sweep" ? wireReq.context : null,
      reactionContext: wireReq?.kind === "reaction.move" ? wireReq.context : null,
      operativeCombatContext: wireReq?.kind.startsWith("opcombat.") || wireReq?.kind === "event.chooseForce" ? wireReq.context : null,
      missionEventHistory: mission?.kind === "mission_environ" ? [
        ...mission.seenEventIds.map(id => "event:" + id),
        ...mission.resolvedConflictGroups.map(id => "conflict:" + id),
        ...(flags?.blockCreatures ? ["block_creatures"] : []),
        ...(flags?.blockEnemySearch ? ["block_enemy_search"] : []),
        ...(flags?.blockBonusDraws ? ["block_bonus_draws"] : []),
        ...Array.from({ length: flags?.extraBonusDraws ?? 0 }, () => "grant_extra_bonus_draw"),
      ] : [],
      missionDraw: mission?.kind === "mission_environ" ? {
        environId: mission.environId, drawCount: mission.drawCount, drawLimit: mission.drawLimit,
        ...(interrupted?.kind === "mission_card" && { interruptedCardId: interrupted.cardId }),
      } : null,
      obsSeq,
      tier: ruleset.tier,
      hqMode: ruleset.hqMode ?? "disabled",
      orderMaps: this.#v2OrderMaps,
      handleTable: this.#v2HandleTables[role],
      hasActiveDecision: wireReq !== null && outcome === null,
      activeDecisionKind: wireReq !== null && outcome === null ? wireReq.kind : null,
      activeDecisionOrdinal: wireReq !== null && outcome === null ? wireReq.promptOrdinal : null,
      ...(eliminatedOperativesByRole !== undefined ? { eliminatedOperativesByRole } : {}),
      ...(movedUnitIds !== undefined ? { movedUnitIds } : {}),
    });
    if (outcome !== null && baseV2.terminalOutcome === null) {
      return {
        ...baseV2,
        waitingOn: [],
        hasActiveDecision: false,
        activeDecisionKind: null,
        activeDecisionOrdinal: null,
        terminalOutcome: {
          winner: outcome.winner,
          reason: outcome.reason,
          finalVp: {
            insurgent: outcome.insurgentVp,
            hegemony: outcome.insurgentVp === 0 ? 0 : -outcome.insurgentVp,
          },
        },
      };
    }
    return baseV2;
  }

  #initV2Streams(): void {
    this.#syncV2DecisionTokens();
    const snapshots = {} as Record<Role, ObservedStateV2>;
    for (const role of CANONICAL_ROLE_ORDER) {
      const snap = this.#projectV2Snapshot(role, 0);
      snapshots[role] = snap;
      this.#v2EventsByRole[role] = [
        {
          seq: 0,
          turn: snap.turn,
          phase: snap.phase,
          kind: "state.init",
          body: { snapshot: deepCloneJson(snap) },
        },
      ];
    }
    this.#v2LatestSnapshotByRole = snapshots;
  }

  #syncV2Streams(candidateRoles: readonly Role[], eventKind = "observation.delta"): void {
    this.#syncV2DecisionTokens();
    for (const role of candidateRoles) {
      const appended: ObservationEvent[] = [];
      let prev = this.#v2LatestSnapshotByRole[role];

      // 1. Forward newly arrived role-projected domain events (5068456332) even when snapshot did not change.
      const projectedDomainEvents = this.#projectedEventsByRole[role];
      const alreadyForwarded = this.#v2ForwardedEventCountByRole[role];
      for (let i = alreadyForwarded; i < projectedDomainEvents.length; i += 1) {
        const entry = projectedDomainEvents[i]!;
        const domainV2Seq = this.#v2EventsByRole[role].length;
        this.#v2DomainSeqToV2SeqByRole[role].set(entry.seq, domainV2Seq);
        const mappedCauseSeq =
          entry.causalParentSeq !== null
            ? this.#v2DomainSeqToV2SeqByRole[role].get(entry.causalParentSeq)
            : undefined;
        const cleanData = stripForbiddenV2Keys(deepCloneJson(entry.data));
        const domainEvt: ObservationEvent = {
          seq: domainV2Seq,
          turn: entry.turn,
          phase: entry.phase,
          ...(mappedCauseSeq !== undefined ? { causeSeq: mappedCauseSeq } : {}),
          kind: entry.kind,
          body: {
            ...cleanData,
            actorRole: entry.actorRole,
            summary: entry.summary,
          },
        };
        this.#v2EventsByRole[role].push(domainEvt);
        appended.push(domainEvt);
        prev = {
          ...prev,
          obsSeq: domainV2Seq,
          turn: entry.turn,
          phase: entry.phase,
        };
      }
      this.#v2ForwardedEventCountByRole[role] = projectedDomainEvents.length;

      // 2. Emit snapshot delta event iff observable state changed (excluding obsSeq) or explicit concession.
      const nextSeq = this.#v2EventsByRole[role].length;
      const next = this.#projectV2Snapshot(role, nextSeq);

      const { obsSeq: _pSeq, ...prevComparable } = prev;
      const { obsSeq: _nSeq, ...nextComparable } = next;
      const changed =
        eventKind === "game.conceded" ||
        canonicalStringify(prevComparable) !== canonicalStringify(nextComparable);

      if (changed) {
        const deltaEvt = createObservationDeltaEvent(prev, next, nextSeq, eventKind);
        this.#v2EventsByRole[role].push(deltaEvt);
        appended.push(deltaEvt);
        this.#v2LatestSnapshotByRole[role] = next;
      } else if (appended.length > 0) {
        this.#v2LatestSnapshotByRole[role] = prev;
      }

      if (appended.length === 0) {
        continue;
      }

      const listeners = this.#v2SessionListenersByRole[role];
      if (listeners.size > 0) {
        const batch: ObservationBatch = {
          role,
          fromSeq: appended[0]!.seq,
          toSeq: appended[appended.length - 1]!.seq,
          events: deepCloneJson(appended),
          snapshot: deepCloneJson(this.#v2LatestSnapshotByRole[role]),
        };
        for (const listener of [...listeners]) {
          try {
            listener(deepCloneJson(batch));
          } catch {
            // Post-commit listener errors never roll back authoritative state.
          }
        }
      }
    }
  }

  createPlayerSession<R extends Role>(role: R): PlayerSession<R> {
    return new LocalPlayerSession<R>(this, role);
  }

  getObservedStateV2(role: Role): ObservedStateV2 {
    return deepCloneJson(this.#v2LatestSnapshotByRole[role]);
  }

  getObservationBatch(role: Role, fromSeq = 0): ObservationBatch {
    const events = this.#v2EventsByRole[role];
    const clampedFrom = Math.max(0, Math.floor(fromSeq));
    const slice = events.filter((e) => e.seq >= clampedFrom);
    const toSeq = events.length > 0 ? events[events.length - 1]!.seq : 0;
    return {
      role,
      fromSeq: clampedFrom,
      toSeq,
      events: deepCloneJson(slice),
      snapshot: deepCloneJson(this.#v2LatestSnapshotByRole[role]),
    };
  }

  getWireDecisionRequest(role: Role): WireDecisionRequest | null {
    if (this.#getAuthoritativeOutcome() !== null) {
      return null;
    }
    const tokenInfo = this.#v2ActiveDecisionTokensByRole[role];
    const window = this.#state.activeDecisionWindow;
    if (tokenInfo === null || window === undefined || window === null) {
      return null;
    }
    const prompt =
      window.mode === "single"
        ? window.prompt.role === role
          ? window.prompt
          : undefined
        : window.prompts.find((p) => p.role === role);
    if (prompt === undefined) {
      return null;
    }
    let context = prompt.context;
    // Project only encounter metadata and already settled round totals, never raw rolls or modifiers.
    if (prompt.kind === "opcombat.posture" || prompt.kind === "opcombat.allocateWounds") {
      const frame = this.#state.frameStack?.find(f => f.frameId === context["frameId"]);
      if (frame?.kind === "operative_combat" && frame.defenderRole === role &&
          frame.environId === context["environId"]) {
        const pending = frame.modifiers["pendingRoundOutcome"] as Record<string, unknown> | undefined;
        context = {
          ...context, source: frame.source, mode: frame.weaponMode, objective: frame.objective,
          ...(frame.source === "operatives" && { attackerIds: frame.attackerIds }),
          creatureId: frame.modifiers["creatureId"], speciesId: frame.modifiers["speciesId"],
          ...(prompt.kind === "opcombat.allocateWounds" && frame.inactiveDefenderIds.length
            ? { defenderIds: [...frame.activeDefenderIds, ...frame.inactiveDefenderIds] } : {}),
          ...(frame.combatCaptiveIds.length ? { combatCaptiveIds: frame.combatCaptiveIds } : {}),
          creatureWounds: frame.modifiers["creatureWounds"],
          attackerLoss: pending?.["totalAttWounds"], captures: pending?.["totalCaptures"],
        };
      }
    }
    return {
      promptOrdinal: tokenInfo.promptOrdinal,
      decisionToken: tokenInfo.decisionToken,
      kind: prompt.kind,
      deadlinePhase: this.#state.phase,
      context: projectPromptContext(prompt.kind, context),
    };
  }

  /**
   * V2 seat-bound decision submission keyed strictly by opaque `decisionToken`.
   * Rejects duplicate, expired, wrong-seat, or already-committed simultaneous barrier
   * submissions with uniform `INVALID_DECISION_TOKEN` (zero `STALE_REVISION` probing leaks).
   */
  submitSessionDecision<R extends Role>(
    role: R,
    submission: SessionDecisionSubmission,
  ): SessionResult {
    if (this.#getAuthoritativeOutcome() !== null) {
      return makeSessionError("MATCH_TERMINATED");
    }
    const tokenInfo = this.#v2ActiveDecisionTokensByRole[role];
    if (
      tokenInfo === null ||
      typeof submission.decisionToken !== "string" ||
      submission.decisionToken !== tokenInfo.decisionToken
    ) {
      return makeSessionError("INVALID_DECISION_TOKEN");
    }

    const legacyPublicToken = this.#promptTokens.activeTokenByRole[role]?.publicToken;
    if (legacyPublicToken === undefined) {
      return makeSessionError("INVALID_DECISION_TOKEN");
    }

    const beforeSeq = this.#v2EventsByRole[role].length;
    const res = this.submitDecision(role, {
      expectedView: { role, revision: this.getViewRevision(role) },
      promptId: legacyPublicToken,
      action: submission.action,
    });

    if (!res.ok) {
      if (res.code === "ENGINE_FAULT") {
        return makeSessionError("ENGINE_FAULT");
      }
      if (res.code === "INVALID_ACTION") {
        return makeSessionError("INVALID_ACTION");
      }
      return makeSessionError("INVALID_DECISION_TOKEN");
    }

    return {
      ok: true,
      batch: this.getObservationBatch(role, beforeSeq),
    };
  }

  /**
   * Authoritative `Concede` command (ADR 0004 D6).
   * Transitions the match to a terminal `GameOutcome` (`reason: "concession"`, winner = opposing role)
   * and unlocks post-match disclosure strictly after authoritative confirmation.
   */
  concede(role: Role): ConcedeResult {
    if (this.#getAuthoritativeOutcome() !== null) {
      return {
        ok: false,
        code: "MATCH_TERMINATED",
        message: STATIC_SESSION_ERROR_MESSAGES.MATCH_TERMINATED,
      };
    }

    const winner: Role = role === "insurgent" ? "hegemony" : "insurgent";
    const outcome: GameOutcome = {
      winner,
      reason: "concession",
      insurgentVp: 0,
      vpThreshold: this.#catalog.victorySchedule.vpThreshold,
      turn: this.#state.turn,
    };

    const nextRevision = this.#state.revision + 1;
    const recorded: RecordedAction = {
      revision: nextRevision,
      turn: this.#state.turn,
      phase: this.#state.phase,
      role,
      action: { type: "session.concede", data: { concedingRole: role } },
    };

    // Clean up frame-dependent actionDeck zones before clearing frameStack (5069261108)
    let nextActionDeck = this.#state.actionDeck;
    if (nextActionDeck !== undefined) {
      const stranded: string[] = [...nextActionDeck.resolving];
      const batchKeys = Object.keys(nextActionDeck.reservedBonusBatches).sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      for (const batchKey of batchKeys) {
        const cards = nextActionDeck.reservedBonusBatches[batchKey];
        if (cards !== undefined && cards.length > 0) {
          stranded.push(...cards);
        }
      }
      if (stranded.length > 0 || batchKeys.length > 0) {
        nextActionDeck = {
          ...nextActionDeck,
          discardPile: [...nextActionDeck.discardPile, ...stranded],
          resolving: [],
          reservedBonusBatches: {},
        };
      }
    }

    // Clean up any in_transit board entities before clearing frameStack so invariants hold
    let nextBoard =
      this.#state.board !== undefined
        ? {
            ...this.#state.board,
            activeTurnPhase: "game_over" as const,
            outcome,
          }
        : undefined;
    if (nextBoard !== undefined) {
      let unitsChanged = false;
      const cleanedUnits = { ...nextBoard.units };
      for (const [uid, unit] of Object.entries(nextBoard.units)) {
        if (unit.status === "in_transit") {
          unitsChanged = true;
          cleanedUnits[uid] = {
            ...unit,
            status: "pool",
            environId: null,
            originEnvironId: null,
          };
        }
      }
      let opsChanged = false;
      const cleanedOps = { ...nextBoard.operatives };
      for (const [oid, op] of Object.entries(nextBoard.operatives)) {
        if (op.lane === "in_transit") {
          opsChanged = true;
          cleanedOps[oid] = {
            ...op,
            lane: "reserve",
            environId: null,
          };
        }
      }
      let trChanged = false;
      const cleanedTr = { ...nextBoard.transports };
      for (const [tid, tr] of Object.entries(nextBoard.transports)) {
        if (tr.zone === "in_transit") {
          trChanged = true;
          cleanedTr[tid] = {
            ...tr,
            zone: "deck",
            environId: null,
            ownerOperativeId: null,
          };
          if (tr.ownerOperativeId !== null && cleanedOps[tr.ownerOperativeId]?.transportId === tid) {
            opsChanged = true;
            cleanedOps[tr.ownerOperativeId] = {
              ...cleanedOps[tr.ownerOperativeId]!,
              transportId: null,
            };
          }
        }
      }
      if (unitsChanged || opsChanged || trChanged) {
        nextBoard = {
          ...nextBoard,
          ...(unitsChanged ? { units: cleanedUnits } : {}),
          ...(opsChanged ? { operatives: cleanedOps } : {}),
          ...(trChanged ? { transports: cleanedTr } : {}),
        };
      }
    }

    const prevViewRevs = this.#state.viewRevisions ?? { insurgent: 0, hegemony: 0 };
    const nextState: GameState = {
      ...this.#state,
      revision: nextRevision,
      phase: "game_over",
      pendingDecisions: [],
      activeDecisionWindow: null,
      ...(this.#state.frameStack !== undefined ? { frameStack: [] } : {}),
      ...(nextActionDeck !== undefined ? { actionDeck: nextActionDeck } : {}),
      actionLog: [...this.#state.actionLog, recorded],
      viewRevisions: {
        insurgent: prevViewRevs.insurgent + 1,
        hegemony: prevViewRevs.hegemony + 1,
      },
      ...(nextBoard !== undefined ? { board: nextBoard } : {}),
    };

    const beforeEventCursors: Record<Role, number> = {
      insurgent: countVisibleEventsForRole(this.#state.events, "insurgent"),
      hegemony: countVisibleEventsForRole(this.#state.events, "hegemony"),
    };
    const beforeSeq = this.#v2EventsByRole[role].length;
    this.#concessionOutcome = outcome;
    this.#state = nextState;
    this.#barrierCommitments = null;
    this.#undoState = {
      checkpoint: null,
      blockedReason: "terminal_outcome",
    };
    this.#promptTokens = this.#syncPromptTokens(this.#promptTokens, nextState, null);
    this.#stateHashesByRevision[nextState.revision] = this.#computeCurrentStateHash(
      nextState,
      null,
    );

    this.#notifyRoles(CANONICAL_ROLE_ORDER, beforeEventCursors);
    this.#syncV2Streams(CANONICAL_ROLE_ORDER, "game.conceded");

    return {
      ok: true,
      outcome: deepCloneJson(outcome),
      batch: this.getObservationBatch(role, beforeSeq),
    };
  }

  /**
   * Returns the post-match hidden-state disclosure payload strictly AFTER authoritative
   * terminal confirmation (`outcome !== null`). Returns `null` while the match is active.
   */
  getPostMatchDisclosure(_role: Role): PostMatchDisclosurePayload | null {
    const outcome = this.#getAuthoritativeOutcome();
    if (outcome === null) {
      return null;
    }
    return {
      authorized: true,
      outcome: deepCloneJson(outcome),
      secretBaseLocationId: this.#state.secretBase.locationId,
      secretBaseRevealed: this.#state.secretBase.revealed,
      totalAuthoritativeActions: this.#state.actionLog.length,
    };
  }

  subscribeSession(role: Role, listener: (batch: ObservationBatch) => void): () => void {
    this.#v2SessionListenersByRole[role].add(listener);
    return () => {
      this.#v2SessionListenersByRole[role].delete(listener);
    };
  }
}
