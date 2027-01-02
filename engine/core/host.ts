import { resolveEffectiveUnitTemplate } from "./unit-resolve.js";
import { detectionBaseDelta } from "./catalog.js";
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
import { publicProvinceSummary, publicScenarioSummary, type PublicCatalog } from "./catalog.js";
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
import { LocalPlayerSession, LocalSeatClient, LocalSessionStorageClient } from "./local-client.js";
import {
  buildManifestOrderMaps,
  createObservationDeltaEvent,
  EphemeralHandleTable,
  reduceDisclosedPossessionsFromEvents,
  stripForbiddenV2Keys,
  toObservedStateV2,
  type ManifestOrderMaps,
  type ObservationBatch,
  type ObservationEvent,
  type ObservedCargoGroupV2,
  type ObservedConfiscatedOwnerMetadataV2,
  type ObservedDisclosedPossessionV2,
  type ObservedMissionSelectionContinuationV2,
  type ObservedOperativeCombatContinuationV2,
  type ObservedSearchContinuationV2,
  type ObservedStateV2,
} from "./observation.js";
import type { AliasFn } from "./projection/military.js";
import type {
  ConcedeResult,
  PlayerSession,
  PostMatchDisclosurePayload,
  SessionDecisionSubmission,
  SessionErrorCode,
  SessionResult,
  WireDecisionRequest,
} from "./session.js";
import type { GameOutcome, OperativeCombatFrame, ResolutionFrame, SearchFrame } from "./frames.js";
import {
  collectConcealedEnemyUnitIds,
  computeCanonicalViewSignature,
  countVisibleEventsForRole,
  materializeSingleEventForRole,
  projectPromptContext,
  projectLastKnownForRole,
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
  type PersistedV2SessionState,
  type LegacyEventVisibilityReconstructionContext,
  type LegacyEventVisibilityReconstructionResult,
  type ProjectedRoleHistorySnapshot,
  type ReplayHostDriver,
  type SaveValidationExpectations,
  type SeatPromptTokenSnapshot,
  type UndoCheckpointVerificationContext,
} from "./replay.js";
import { createRngForTier, restoreAnyRng } from "./rng-adapter.js";
import { ALIAS_KINDS, EphemeralHandleTable as RuntimeHandles, isRawGeneratedId,
  formatCargoCarrierRawKey, formatConcealedStackRawKey, type ConcealedStackLocationKind, resolveAliasedActionFields, type AliasKind } from "./ephemeral-handles.js";
import { advanceEventPrefixDigest, createInitialEventPrefixDigest, PUBLIC_HISTORY_ROLLOVER_BYTES,
  PUBLIC_HISTORY_ROLLOVER_EVENTS, RECENT_ACTION_SUFFIX_MAX_ACTIONS, RECENT_ACTION_SUFFIX_MAX_BYTES,
  deflateRaw, inflateRawExact, retainProvinceCheckpoint } from "./scv3-codec.js";
import { computeStateHashV3, encodeUtf8, encodeScv3SaveEnvelope, decodeScv3SaveEnvelope,
  type Scv3SaveHeaderInput } from "./replay.js";
import { foldObservations } from "./observation.js";
import { projectProvinceSlice } from "./projection/index.js";
import { isUnitVisibleToViewer } from "./projection/military.js";
import type { RetainedPlaybackWindow } from "./client.js";
import { recordPhaseRewindCheckpoint, clearPhaseRewindCheckpoints, compactRewindLineageSummaries,
  createEmptyInterveningBarrierSummary, evaluatePhaseRewindEligibility, restoreFromPhaseRewindCheckpoint,
  type PhaseRewindCheckpoint } from "./undo-runtime.js";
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
  readonly tier?: RulesetConfig["tier"];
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
    rng: createRngForTier(options.tier ?? "star_system", options.seed),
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
  const province = ruleset.config.tier === "province" && scenario;
  const systems = province ? campaign.galaxy.systems.filter(s => province.activeSystemIds.includes(s.id)) : campaign.galaxy.systems;
  const counts = (role: Role) => {
    const totals: Record<string, number> = {};
    const affinities: Record<string, Record<string, number>> = {};
    for (const { unitTemplateId: id, count, environType } of scenario!.startingForces[role].units) {
      totals[id] = (totals[id] ?? 0) + count;
      if (environType) {
        const row = affinities[id] ??= {};
        row[environType] = (row[environType] ?? 0) + count;
      }
    }
    return { totals, affinities };
  };
  const setup = province && province.provinceSetup;
  const starting = province && { insurgent: counts("insurgent"), hegemony: counts("hegemony") };
  return {
    ...(province && starting && deepCloneJson({
      entrySystems: systems.flatMap(s => s.offMapEntryRoutes?.length ? [{ systemId: s.id, routes: s.offMapEntryRoutes }] : []),
      sovereigns: (campaign.sovereigns ?? []).filter(s => !province.activeSovereignIds || province.activeSovereignIds.includes(s.id)),
      royalHomePlanetIds: [...new Set(campaign.characters.flatMap(c => c.royalHomePlanetIds ?? []))],
      expandedDiceRows: campaign.expandedDiceRows ?? [],
      substituteTemplates: campaign.substituteTemplates ?? [],
      ...(campaign.substituteCapsByRole && { substituteCapsByRole: campaign.substituteCapsByRole }),
      populationHomeworlds: campaign.galaxy.populationHomeworlds ?? {},
      ...(setup && { provinceSetup: {
        ...setup,
        ...(province.startingInsurgentDeploymentPlanetIds !== undefined
          ? { startingInsurgentDeploymentPlanetIds: province.startingInsurgentDeploymentPlanetIds }
          : {}),
        insurgentStartsOffMap:
          setup.insurgentZeroControlledStartPolicy === "off_map_entry_turn1" &&
          !systems.some(s => s.planets.some(p => (province.planetOverrides?.[p.id]?.controlState ??
            (province.setupMode === "late_uprising" && p.lateStartInsurgentControlled ? "insurgent_controlled" : null))
            === "insurgent_controlled")) } }),
      specialPurchaseCapsByRole: province.specialPurchaseCapsByRole ?? { insurgent: {}, hegemony: {} },
      startingForceCountsByRole: { insurgent: starting.insurgent.totals, hegemony: starting.hegemony.totals },
      startingForceAffinitiesByRole: { insurgent: starting.insurgent.affinities, hegemony: starting.hegemony.affinities },
      scheduledReinforcements: province.reinforcements,
    })),
    manifest: deepCloneJson(campaign.manifest),
    scenarioId,
    scenarioName: scenario?.name ?? scenarioId,
    ...(scenario?.description !== undefined ? { scenarioDescription: scenario.description } : {}),
    ...(scenario?.difficultyLabel !== undefined ? { scenarioDifficultyLabel: scenario.difficultyLabel } : {}),
    ...(scenario?.recommendedTutorial !== undefined ? { scenarioRecommendedTutorial: scenario.recommendedTutorial } : {}),
    ...(scenario?.estimatedMinutes !== undefined ? { scenarioEstimatedMinutes: scenario.estimatedMinutes } : {}),
    ...(scenario !== undefined ? { scenarioSetupMode: scenario.setupMode } : {}),
    ...(scenario?.briefing !== undefined ? { scenarioBriefing: deepCloneJson(scenario.briefing) } : {}),
    ...(scenario?.assetRefs !== undefined ? { scenarioAssetRefs: deepCloneJson(scenario.assetRefs) } : {}),
    campaignScenarios: campaign.scenarios.map(publicScenarioSummary),
    turnLimit: scenario?.turnLimit ?? 6,
    ruleset: deepCloneJson(ruleset.config),
    systems: deepCloneJson(systems),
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
    units: deepCloneJson(campaign.units.map(unit => resolveEffectiveUnitTemplate(unit, ruleset.config.tier))),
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
      initialLoyaltyByPlanet: Object.fromEntries(systems.flatMap(sys =>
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

interface CheckpointContinuation {
  undoState: SerializedUndoState;
  barrierCommitments: BarrierCommitments | null;
  promptTokenState: SeatPromptTokenSnapshot;
  committedInPhase: number;
  beforeUndoCount: number;
  beforeUndoStack: readonly PhaseRewindCheckpoint[];
  humanRole: Role;
  sessionMode: "solo" | "pvp";
}

interface SeatBase {
  obsSeq: number;
  promptOrdinal: number;
  lastPublicTurnStartObsSeq: number;
  handleTable: ReturnType<EphemeralHandleTable["serialize"]>;
  aliases: readonly { kind: AliasKind; next: number; entries: ReturnType<RuntimeHandles["entriesForKind"]> }[];
  disclosedPossessions?: readonly ObservedDisclosedPossessionV2[];
}

export type HostSaveOptions = (Scv3SaveHeaderInput | { readonly header: Scv3SaveHeaderInput }) & {
  readonly viewerRole?: Role;
  readonly scv2Blob?: string;
};

function decodeText(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += "%" + byte.toString(16).padStart(2, "0");
  return decodeURIComponent(text);
}

// Match the legacy solo storage format without importing the UI into the simulation.
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function maskLegacy(bytes: Uint8Array): Uint8Array {
  const key = encodeUtf8("starcell-opaque-v1-storage-mask");
  return bytes.map((byte, i) => byte ^ key[i % key.length]! ^ (i * 31));
}

function wrapLegacy(hostBlob: OpaqueSaveBlob): string {
  const bytes = maskLegacy(encodeUtf8(JSON.stringify({ formatVersion: 1, hostBlob })));
  let result = "scv2:";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = bytes[i]! * 65536 + (bytes[i + 1] ?? 0) * 256 + (bytes[i + 2] ?? 0);
    result += alphabet[n >>> 18]! + alphabet[(n >>> 12) & 63]! +
      (i + 1 < bytes.length ? alphabet[(n >>> 6) & 63] : "=") + (i + 2 < bytes.length ? alphabet[n & 63] : "=");
  }
  return result;
}

function unwrapLegacy(text: string): OpaqueSaveBlob {
  const bytes = new Uint8Array(Math.floor((text.length - 5) * 3 / 4));
  let value = 0, bits = 0, length = 0;
  for (const char of text.slice(5)) {
    if (char === "=") break;
    const digit = alphabet.indexOf(char);
    if (digit < 0) throw new ReplayValidationError("INVALID_SAVE", "Invalid legacy envelope");
    value = value * 64 + digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[length++] = value >>> bits;
      value &= (1 << bits) - 1;
    }
  }
  const envelope = JSON.parse(decodeText(maskLegacy(bytes.subarray(0, length))));
  if (envelope.formatVersion !== 1) throw new ReplayValidationError("INVALID_SAVE", "Invalid legacy envelope");
  return envelope.hostBlob;
}

function saveCheck(valid: unknown): asserts valid {
  if (!valid) throw new ReplayValidationError("INVALID_SAVE", "Invalid checkpoint continuation");
}

function withoutHistory(state: GameState): GameState {
  return { ...state, actionLog: [], events: [], eventVisibilityBySeq: {} };
}

function normalizeConcededBoard(board: StarSystemBoardState): StarSystemBoardState {
  const province = board.province!;
  const units = { ...board.units };
  const operatives = { ...board.operatives };
  const transports = { ...board.transports };
  const pool = { ...province.economy?.poolRemainingByTemplate };
  const returned = new Set<string>();
  const links = { environId: null, planetId: null, driftSystemId: null, orbitalStackKind: null };
  for (const [id, u] of Object.entries(units)) {
    if (!["in_transit", "in_orbit", "in_drift", "loaded_cargo", "off_map_reserve"].includes(u.status)) continue;
    returned.add(id);
    units[id] = { ...u, ...links, status: "pool", originEnvironId: null, carrierUnitId: null,
      movedThisSegment: false, reactedThisSegment: false };
    pool[u.templateId] = (pool[u.templateId] ?? 0) + 1;
  }
  const spaceTransports = new Set(Object.values(transports).filter(t =>
    ["in_transit", "in_orbit", "in_drift"].includes(t.zone) ||
    returned.has(t.currentMilitaryUnitId ?? "")).map(t => t.id));
  const moved = new Set<string>();
  for (const [id, op] of Object.entries(operatives)) {
    if (op.lane === "eliminated") continue;
    if (op.lane === "in_transit" || (op.environId === null && (op.planetId != null || op.driftSystemId != null)) ||
        returned.has(op.currentMilitaryUnitId ?? "") || spaceTransports.has(op.transportId ?? "")) {
      moved.add(id);
      operatives[id] = { ...op, ...links, lane: "reserve", currentMilitaryUnitId: null,
        guardedById: null, transportId: null, movedThisSegment: false };
    }
  }
  for (const [id, tr] of Object.entries(transports)) {
    const deck = spaceTransports.has(id) || moved.has(tr.ownerOperativeId ?? "");
    if (deck) spaceTransports.add(id);
    transports[id] = { ...tr,
      ...(deck && { ...links, zone: "deck", ownerOperativeId: null, currentMilitaryUnitId: null, movedThisSegment: false }),
      ...(tr.pendingNonRepairableReturnAtCheckpoint && { pendingNonRepairableReturnAtCheckpoint: false }),
    };
  }
  for (const [id, op] of Object.entries(operatives)) {
    if (op.transportId && spaceTransports.has(op.transportId)) operatives[id] = { ...op, transportId: null };
  }
  return { ...board, units, operatives, transports,
    ...(board.pendingOffMapRoster && { pendingOffMapRoster: {
      insurgent: { operativeIds: [], transportIds: [] }, hegemony: { operativeIds: [], transportIds: [] },
    } }),
    province: {
      ...province,
      clock: { ...province.clock, phase: "game_over", strategicStage: "game_over", interruptStack: [] },
      orbits: {}, driftStacks: {}, cargoByCarrier: {},
      sovereigns: Object.fromEntries(Object.entries(province.sovereigns ?? {}).map(([id, s]) =>
        [id, { ...s, currentMilitaryUnitId: null, orbitalStackKind: null }])),
      ...(province.economy && { economy: { ...province.economy, poolRemainingByTemplate: pool,
        pendingPurchases: [], dueReinforcements: [], deferredReinforcements: [] } }),
      ...(province.hq && "inTransit" in province.hq && { hq: { ...province.hq, inTransit: null } }),
      pendingDominoQueue: [], pendingOffMapEntryByRole: {}, openFleetBattleFoughtPlanetIds: [],
      preMoveLedger: {}, blockingLedgerByPlanet: {}, driftRecoveryEligibleStackIds: [], resolvingMissionEnvironId: null,
    },
  };
}

function findLastFrame<T extends ResolutionFrame>(
  stack: readonly ResolutionFrame[] | undefined,
  predicate: (frame: ResolutionFrame) => frame is T,
): T | undefined {
  if (!stack) return undefined;
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const frame = stack[i]!;
    if (predicate(frame)) return frame;
  }
  return undefined;
}

function aliasKind(id: string): AliasKind | null {
  if (!isRawGeneratedId(id)) return null;
  if (/^(unit|u_subvert)_/.test(id)) return "unit";
  if (/^(grp|mg)_/.test(id)) return "group";
  if (/^(reinf|prv_\w+_reinf)_/.test(id)) return "reinf";
  if (id.startsWith("sub_")) return "substitute";
  if (id.startsWith("drift_")) return "drift";
  if (id.startsWith("batch_")) return "batch";
  if (id.startsWith("domino_")) return "domino";
  return "scope";
}

// Visit identifiers in records (including keyed selections) and nested arrays alike.
function mapIds<T>(value: T, convert: (id: string, field: string) => string, field = ""): T {
  if (typeof value === "string") return convert(value, field) as T;
  if (Array.isArray(value)) return value.map(item => mapIds(item, convert, field)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) =>
    [convert(k, field), mapIds(v, convert, k)])) as T;
  return value;
}

function canonicalSubmission(action: GameAction, table: RuntimeHandles): GameAction {
  return mapIds(action, (value, field) => {
    if (!value.startsWith("vh_") && !isRawGeneratedId(value)) return value;
    const expectedKinds: readonly AliasKind[] = /unit|carrier/i.test(field) ? ["unit"] :
      /group/i.test(field) ? ["group"] : /operative|pilot|passenger/i.test(field) ? ["substitute"] :
      /drift/i.test(field) ? ["drift"] : /batch/i.test(field) ? ["batch"] :
      /scope|crossing|stack/i.test(field) ? ["scope"] : /reinf/i.test(field) ? ["reinf"] :
      /domino/i.test(field) ? ["domino"] : ALIAS_KINDS;
    const resolved = resolveAliasedActionFields(table, { value }, [{ path: "value", expectedKinds }]);
    if (!resolved.ok) throw new RangeError("Invalid viewer handle");
    return resolved.canonicalAction.value;
  });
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
  // Seat history follows the public playback floor, independently of private checkpoints.
  #retainedSeatEventsByRole: Record<Role, EventLogEntry[]> = { insurgent: [], hegemony: [] };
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
  #runtimeHandles = { insurgent: new RuntimeHandles("insurgent"), hegemony: new RuntimeHandles("hegemony") };
  #focusedKind: Partial<Record<Role, DecisionKind>> = {};
  #drafts = { insurgent: new Map<string, string>(), hegemony: new Map<string, string>() };
  #draftOrdinal = { insurgent: 0, hegemony: 0 };
  #eventPrefixDigest = createInitialEventPrefixDigest();
  #streamBaseSeqByRole = { insurgent: 0, hegemony: 0 };
  #replayFloorObsSeqByRole = { insurgent: 0, hegemony: 0 };
  #importedViewerObsSeqByRole: Record<Role, number | null> = { insurgent: null, hegemony: null };
  #lastPublicTurnStartObsSeqByRole = { insurgent: 0, hegemony: 0 };
  #playbackBase!: Record<Role, ObservedStateV2>;
  #checkpoint?: ReturnType<typeof retainProvinceCheckpoint<GameState>>;
  #archivedActions: RecordedAction[] = [];
  #publicHistoryBytes = { insurgent: 2, hegemony: 2 };
  #committedInPhase = 0;
  #beforeUndoCount = 0;
  #beforeUndoStack: readonly PhaseRewindCheckpoint[] = [];
  #frozenPublicPoolByViewer: Record<Role, Readonly<Record<string, number>> | null> = {
    insurgent: null,
    hegemony: null,
  };
  #frozenPublicFpByViewer: Record<Role, number | null> = {
    insurgent: null,
    hegemony: null,
  };
  #disclosedPossessionsBaseByRole: Record<Role, readonly ObservedDisclosedPossessionV2[]> = {
    insurgent: [],
    hegemony: [],
  };
  readonly #possessionCatalogOrdinalById: ReadonlyMap<string, number>;
  readonly #possessionNonRepairableById: ReadonlyMap<string, boolean>;

  #makeProvinceAliasFn(role: Role): AliasFn {
    return (id, kind) => {
      if (kind === "scope") {
        return this.#runtimeHandles[role].toAlias("scope", id);
      }
      const detected = aliasKind(id);
      return detected ? this.#runtimeHandles[role].toAlias(detected, id) : id;
    };
  }

  #isOpposingPurchaseWindowConcealed(
    board: StarSystemBoardState,
    viewerRole: Role,
  ): boolean {
    const province = board.province;
    if (!province) return false;
    const opponentRole: Role = viewerRole === "insurgent" ? "hegemony" : "insurgent";
    const win = this.#state.activeDecisionWindow;
    if (win) {
      const prompts = win.mode === "single" ? [win.prompt] : win.prompts;
      for (const p of prompts) {
        if (
          p.role === opponentRole &&
          (p.kind === "province.purchaseUnits" || p.kind === "province.deployReinforcements")
        ) {
          return true;
        }
      }
    }
    const batches = province.economy?.pendingPurchases;
    if (Array.isArray(batches)) {
      for (const batch of batches) {
        if (
          batch &&
          typeof batch === "object" &&
          (batch as { role?: unknown }).role === opponentRole
        ) {
          const committed = (batch as { committedEntryOrders?: unknown }).committedEntryOrders;
          if (!Array.isArray(committed) || committed.length === 0) {
            return true;
          }
        }
      }
    }
    const purchasingComplete = (province.economy as { purchasingComplete?: unknown } | undefined)
      ?.purchasingComplete;
    if (
      province.clock.activeRole === opponentRole &&
      purchasingComplete === false &&
      this.#state.frameStack?.some(
        (f) => f.kind === "province_setup_stage" || f.kind === "province_turn_economy",
      )
    ) {
      return true;
    }
    return false;
  }

  #computeProvinceVisiblePoolAndFp(
    board: StarSystemBoardState,
    role: Role,
  ): {
    readonly visibleUnitPoolRemaining: Readonly<Record<string, number>>;
    readonly visibleForcePointsByRole: Readonly<Partial<Record<Role, number>>>;
  } {
    const province = board.province!;
    const economy = province.economy;
    const opponentRole: Role = role === "insurgent" ? "hegemony" : "insurgent";
    const hqMode = province.hq?.mode ?? this.#getRulesetConfig().hqMode ?? "disabled";
    const concealed = this.#isOpposingPurchaseWindowConcealed(board, role);

    const livePool = economy?.poolRemainingByTemplate ?? {};
    const liveFp = economy?.forcePointsByRole ?? board.forcePointsByRole ?? { insurgent: 0, hegemony: 0 };

    // Capture or clear frozen pre-window public snapshots for opposing hiddenStrength:false pools & FP.
    if (concealed) {
      if (this.#frozenPublicPoolByViewer[role] === null) {
        const prevPool = this.#v2LatestSnapshotByRole?.[role]?.economy?.poolRemainingByTemplate;
        if (prevPool !== undefined) {
          const captured: Record<string, number> = {};
          for (const [tplId, count] of Object.entries(prevPool)) {
            const tpl = this.#unitTemplatesById.get(tplId);
            if (tpl !== undefined && tpl.role === opponentRole && !tpl.hiddenStrength) {
              captured[tplId] = count;
            }
          }
          this.#frozenPublicPoolByViewer[role] = captured;
        } else {
          // Freshly constructed host mid-window: reconstruct pre-window pool by adding back uncommitted pending units.
          const pendingByTpl = new Map<string, number>();
          const batches = economy?.pendingPurchases ?? [];
          for (const batch of batches) {
            if (
              batch &&
              typeof batch === "object" &&
              (batch as { role?: unknown }).role === opponentRole
            ) {
              const committed = (batch as { committedEntryOrders?: unknown }).committedEntryOrders;
              const unitIds = (batch as { unitIds?: unknown }).unitIds;
              if ((!Array.isArray(committed) || committed.length === 0) && Array.isArray(unitIds)) {
                for (const uid of unitIds) {
                  if (typeof uid !== "string") continue;
                  const unit = board.units[uid];
                  if (unit) {
                    pendingByTpl.set(unit.templateId, (pendingByTpl.get(unit.templateId) ?? 0) + 1);
                  }
                }
              }
            }
          }
          const reconstructed: Record<string, number> = {};
          for (const [tplId, count] of Object.entries(livePool)) {
            const tpl = this.#unitTemplatesById.get(tplId);
            if (tpl !== undefined && tpl.role === opponentRole && !tpl.hiddenStrength) {
              reconstructed[tplId] = count + (pendingByTpl.get(tplId) ?? 0);
            }
          }
          this.#frozenPublicPoolByViewer[role] = reconstructed;
        }
      }
      if (this.#frozenPublicFpByViewer[role] === null) {
        const prevOppFp = this.#v2LatestSnapshotByRole?.[role]?.economy?.forcePointsByRole?.[opponentRole];
        if (typeof prevOppFp === "number") {
          this.#frozenPublicFpByViewer[role] = prevOppFp;
        } else if (
          !(opponentRole === "insurgent" && board.province?.hq?.mode === "relocatable_extension")
        ) {
          // Freshly constructed host mid-window: reconstruct pre-window public FP by adding back uncommitted pending spend.
          let pendingFpSpent = 0;
          for (const batch of economy?.pendingPurchases ?? []) {
            if (
              batch &&
              typeof batch === "object" &&
              (batch as { role?: unknown }).role === opponentRole
            ) {
              const committed = (batch as { committedEntryOrders?: unknown }).committedEntryOrders;
              if (!Array.isArray(committed) || committed.length === 0) {
                const spent = (batch as { fpSpent?: unknown }).fpSpent;
                if (typeof spent === "number") {
                  pendingFpSpent += spent;
                } else if (Array.isArray((batch as { unitIds?: unknown }).unitIds)) {
                  for (const uid of (batch as { unitIds: unknown[] }).unitIds) {
                    const unit = typeof uid === "string" ? board.units[uid] : undefined;
                    const tpl = unit ? this.#unitTemplatesById.get(unit.templateId) : undefined;
                    if (tpl) pendingFpSpent += tpl.forcePointCost;
                  }
                }
              }
            }
          }
          this.#frozenPublicFpByViewer[role] = (liveFp[opponentRole] ?? 0) + pendingFpSpent;
        }
      }
    } else {
      this.#frozenPublicPoolByViewer[role] = null;
      this.#frozenPublicFpByViewer[role] = null;
    }

    const visibleUnitPoolRemaining: Record<string, number> = {};
    const frozenOppPool = this.#frozenPublicPoolByViewer[role];
    for (const [tplId, count] of Object.entries(livePool)) {
      const tpl = this.#unitTemplatesById.get(tplId);
      if (tpl === undefined || tpl.role === role) {
        visibleUnitPoolRemaining[tplId] = count;
        continue;
      }
      // Opposing hiddenStrength: true templates are ALWAYS redacted.
      if (tpl.hiddenStrength) {
        continue;
      }
      // Opposing hiddenStrength: false templates freeze during concealed purchase windows.
      if (concealed && frozenOppPool !== null && Object.hasOwn(frozenOppPool, tplId)) {
        visibleUnitPoolRemaining[tplId] = frozenOppPool[tplId]!;
      } else if (!concealed) {
        visibleUnitPoolRemaining[tplId] = count;
      }
    }
    if (concealed && frozenOppPool !== null) {
      for (const [tplId, count] of Object.entries(frozenOppPool)) {
        if (!Object.hasOwn(visibleUnitPoolRemaining, tplId)) {
          visibleUnitPoolRemaining[tplId] = count;
        }
      }
    }

    const visibleForcePointsByRole: Partial<Record<Role, number>> = {
      [role]: liveFp[role],
    };
    if (role === "hegemony" && hqMode === "relocatable_extension") {
      // Insurgent FP is strictly redacted from Hegemony under relocatable_extension.
    } else if (concealed) {
      const frozenOppFp = this.#frozenPublicFpByViewer[role];
      if (frozenOppFp !== null) {
        visibleForcePointsByRole[opponentRole] = frozenOppFp;
      }
    } else {
      visibleForcePointsByRole[opponentRole] = liveFp[opponentRole];
    }

    return { visibleUnitPoolRemaining, visibleForcePointsByRole };
  }

  #projectSearchContinuation(
    role: Role,
    wireReq: WireDecisionRequest | null,
  ): ObservedSearchContinuationV2 | null {
    const frame = findLastFrame(
      this.#state.frameStack,
      (f): f is SearchFrame => f.kind === "search",
    );
    if (!frame || frame.returnStage === "complete") {
      return null;
    }
    const isHqSweep =
      wireReq?.kind === "hq.sweep" ||
      (frame as SearchFrame & { readonly isHqSweep?: boolean }).isHqSweep === true;
    return {
      searchScopeId: this.#runtimeHandles[role].toAlias("scope", frame.frameId),
      searchingRole: frame.searchingRole,
      targetEnvironId: frame.targetEnvironId,
      targetGroupId: frame.targetGroupId,
      remainingSearchTypes: [...frame.remainingSearchTypes],
      chosenOrder: [...frame.chosenOrder],
      returnStage: frame.returnStage,
      ...(isHqSweep ? { isHqSweep: true } : {}),
    };
  }

  #projectOperativeCombatContinuation(
    board: StarSystemBoardState,
    role: Role,
  ): ObservedOperativeCombatContinuationV2 | null {
    const frame = findLastFrame(
      this.#state.frameStack,
      (f): f is OperativeCombatFrame => f.kind === "operative_combat",
    );
    if (!frame || frame.returnStage === "complete") {
      return null;
    }
    const rawConfiscated = frame.modifiers["confiscatedByCaptive"];
    const authorizedConfiscated: Record<string, readonly string[]> = {};
    if (rawConfiscated && typeof rawConfiscated === "object" && !Array.isArray(rawConfiscated)) {
      for (const [captiveId, rawIds] of Object.entries(rawConfiscated as Record<string, unknown>)) {
        if (!Array.isArray(rawIds)) continue;
        const posIds = rawIds.filter((id): id is string => typeof id === "string" && id.length > 0);
        const captiveRole = board.operatives[captiveId]?.role;
        const authorized =
          captiveRole === role ||
          frame.attackerRole === role ||
          posIds.some((pid) => board.possessions[pid]?.confiscatedByRole === role);
        if (authorized) {
          authorizedConfiscated[captiveId] = [...posIds];
        }
      }
    }

    const ownerMetadata: Record<string, ObservedConfiscatedOwnerMetadataV2> = {};
    const rawOwnerMeta = frame.modifiers["confiscatedOwnerMetadata"];
    if (rawOwnerMeta && typeof rawOwnerMeta === "object" && !Array.isArray(rawOwnerMeta)) {
      for (const [captiveId, meta] of Object.entries(rawOwnerMeta as Record<string, unknown>)) {
        if (board.operatives[captiveId]?.role !== role) continue;
        if (meta && typeof meta === "object" && !Array.isArray(meta)) {
          const rec = meta as Record<string, unknown>;
          const ids = Array.isArray(rec["ownedPossessionIds"])
            ? rec["ownedPossessionIds"].filter((id): id is string => typeof id === "string")
            : [];
          const count =
            typeof rec["possessionCount"] === "number" ? rec["possessionCount"] : ids.length;
          ownerMetadata[captiveId] = { ownedPossessionIds: ids, possessionCount: count };
        }
      }
    } else if (Object.keys(authorizedConfiscated).length > 0) {
      for (const [captiveId, posIds] of Object.entries(authorizedConfiscated)) {
        if (board.operatives[captiveId]?.role === role) {
          ownerMetadata[captiveId] = {
            ownedPossessionIds: [...posIds],
            possessionCount: posIds.length,
          };
        }
      }
    }

    const resolvedSquadProfile =
      frame.modifiers["resolvedSquadProfile"] &&
      typeof frame.modifiers["resolvedSquadProfile"] === "object" &&
      !Array.isArray(frame.modifiers["resolvedSquadProfile"])
        ? deepCloneJson(frame.modifiers["resolvedSquadProfile"] as Readonly<Record<string, unknown>>)
        : undefined;
    const creatureId =
      typeof frame.modifiers["creatureId"] === "string" ? frame.modifiers["creatureId"] : undefined;
    const creatureWounds =
      typeof frame.modifiers["creatureWounds"] === "number"
        ? frame.modifiers["creatureWounds"]
        : undefined;

    return {
      combatScopeId: this.#runtimeHandles[role].toAlias("scope", frame.frameId),
      source: frame.source,
      environId: frame.environId,
      attackerRole: frame.attackerRole,
      defenderRole: frame.defenderRole,
      ...(frame.source !== "squad" ? { attackerIds: [...frame.attackerIds] } : {}),
      round: frame.round,
      weaponMode: frame.weaponMode,
      objective: frame.objective,
      ...(creatureId !== undefined ? { creatureId } : {}),
      ...(creatureWounds !== undefined ? { creatureWounds } : {}),
      ...(resolvedSquadProfile !== undefined ? { resolvedSquadProfile } : {}),
      ...(frame.consecutiveNonProgressRounds !== undefined
        ? { consecutiveNonProgressRounds: frame.consecutiveNonProgressRounds }
        : {}),
      ...(frame.frozenParticipantBonuses !== undefined
        ? { frozenParticipantBonuses: deepCloneJson(frame.frozenParticipantBonuses) }
        : {}),
      ...(frame.combatCaptiveIds.length > 0 ? { combatCaptiveIds: [...frame.combatCaptiveIds] } : {}),
      ...(Object.keys(authorizedConfiscated).length > 0
        ? { confiscatedByCaptive: authorizedConfiscated }
        : {}),
      ...(Object.keys(ownerMetadata).length > 0
        ? { confiscatedOwnerMetadata: ownerMetadata }
        : {}),
      activeDefenderIds: [...frame.activeDefenderIds],
      inactiveDefenderIds: [...frame.inactiveDefenderIds],
      returnStage: frame.returnStage,
    };
  }

  #projectMissionSelectionContinuation(
    board: StarSystemBoardState,
    role: Role,
    wireReq: WireDecisionRequest | null,
  ): ObservedMissionSelectionContinuationV2 | null | undefined {
    const province = board.province;
    if (!province) return undefined;
    const phasingRole = province.clock.activeRole;
    if (role !== phasingRole) {
      // Strictly omitted for non-phasing opponent (pure function of state).
      return undefined;
    }

    const inMissionPhase =
      province.clock.phase === "active_missions" || board.activeTurnPhase === "mission";
    const resolvingEnvId = province.resolvingMissionEnvironId ?? null;
    const hasMissionFrame = Boolean(
      this.#state.frameStack?.some(
        (f) =>
          f.kind === "mission_environ" ||
          f.kind === "mission_card" ||
          f.kind === "mission_group_resolution" ||
          f.kind === "bonus_draw_batch" ||
          f.kind === "mission_cleanup",
      ),
    );
    if (!inMissionPhase && resolvingEnvId === null && !hasMissionFrame) {
      return null;
    }

    const extBoard = board as StarSystemBoardState & {
      readonly completedMissionEnvironIds?: readonly string[];
      readonly selectedMissionEnvironId?: string | null;
      readonly rejectedMissionCodesByEnviron?: Readonly<Record<string, readonly string[]>>;
      readonly missionAssignRetryCount?: number;
    };

    const hasExistingGroups = Object.values(board.missionGroups).some(
      (g) => g.role === role && !g.completed && !g.aborted,
    );

    let stage: "choose_environ" | "assign_environ" | "resolve_existing" | "resolving" | null = null;
    if (wireReq?.kind === "missions.chooseEnviron") {
      stage = "choose_environ";
    } else if (wireReq?.kind === "missions.assign") {
      stage = "assign_environ";
    } else if (resolvingEnvId !== null || hasMissionFrame) {
      stage = "resolving";
    } else if (hasExistingGroups) {
      stage = "resolve_existing";
    } else if (extBoard.selectedMissionEnvironId != null) {
      stage = "assign_environ";
    }

    if (stage === null) {
      return null;
    }

    const ctx = wireReq?.context ?? {};
    const strArr = (val: unknown): string[] =>
      Array.isArray(val) ? val.filter((x): x is string => typeof x === "string") : [];

    const completedEnvironIds = [...(extBoard.completedMissionEnvironIds ?? [])];
    const completedSet = new Set(completedEnvironIds);
    const eligibleEnvironIds = strArr(ctx["eligibleEnvironIds"]);
    const remainingFromCtx = strArr(ctx["remainingEnvironIds"]);
    const remainingEnvironIds =
      remainingFromCtx.length > 0
        ? remainingFromCtx
        : eligibleEnvironIds.filter((e) => !completedSet.has(e));
    const selectedEnvironId =
      resolvingEnvId ??
      extBoard.selectedMissionEnvironId ??
      (typeof ctx["environId"] === "string" ? ctx["environId"] : null);
    const excludedFromCtx = strArr(ctx["excludedMissionCodes"]);
    const excludedMissionCodes =
      excludedFromCtx.length > 0
        ? excludedFromCtx
        : selectedEnvironId !== null
          ? [...(extBoard.rejectedMissionCodesByEnviron?.[selectedEnvironId] ?? [])]
          : [];

    return {
      stage,
      selectedEnvironId,
      remainingEnvironIds,
      completedEnvironIds,
      ...(typeof extBoard.missionAssignRetryCount === "number"
        ? { assignRetryCount: extBoard.missionAssignRetryCount }
        : {}),
      eligibleEnvironIds,
      eligibleOperativeIds: strArr(ctx["eligibleOperativeIds"]),
      usableCampEnvironIds: strArr(ctx["usableCampEnvironIds"]),
      eligibleMissionCodes: strArr(ctx["eligibleMissionCodes"]),
      eligibleCampMissionCodes: strArr(ctx["eligibleCampMissionCodes"]),
      excludedMissionCodes,
      ...(typeof ctx["activeOperativesLteStartingCount"] === "boolean"
        ? { activeOperativesLteStartingCount: ctx["activeOperativesLteStartingCount"] }
        : {}),
      ...(typeof ctx["reservePoolNonEmpty"] === "boolean"
        ? { reservePoolNonEmpty: ctx["reservePoolNonEmpty"] }
        : {}),
    };
  }

  #visibleCursor(role: Role, state = this.#state): number {
    return this.#eventPrefixDigest.visibleCountByRole[role] + countVisibleEventsForRole(state.events, role);
  }

  #nextObsSeq(role: Role): number {
    return this.#streamBaseSeqByRole[role] + this.#v2EventsByRole[role].length;
  }

  #alias<T>(role: Role, value: T): T {
    return mapIds(value, id => {
      const kind = aliasKind(id);
      return kind ? this.#runtimeHandles[role].toAlias(kind, id) : id;
    });
  }

  focusHubTab(role: Role, kind: DecisionKind): boolean {
    const w = this.#state.activeDecisionWindow;
    if (!this.#state.board?.province || w?.mode !== "single" || w.prompt.role !== role) return false;
    const kinds = w.prompt.context["availableKinds"];
    if (!Array.isArray(kinds) || !kinds.includes(kind)) return false;
    this.#focusedKind[role] = kind;
    return true;
  }

  #hubPrompt(state: GameState, prompt: VisiblePrompt, requested?: DecisionKind): VisiblePrompt {
    const w = state.activeDecisionWindow;
    if (w?.mode !== "single" || w.prompt.role !== prompt.role) return prompt;
    const raw = w.prompt.context;
    const available = raw["availableKinds"];
    if (!Array.isArray(available)) return prompt;
    const role = prompt.role;
    const preferred = requested ?? (state === this.#state ? this.#focusedKind[role] : undefined);
    const kind = preferred && available.includes(preferred) ? preferred : prompt.kind;
    const key = String(raw["frameId"] ?? state.frameStack?.at(-1)?.frameId ?? w.prompt.promptId);
    let draftResumeKey = this.#drafts[role].get(key);
    if (!draftResumeKey) {
      draftResumeKey = "drk_" + role[0] + "_" + (++this.#draftOrdinal[role]);
      this.#drafts[role].set(key, draftResumeKey);
    }
    return { ...prompt, kind, draftResumeKey, context: {
      ...projectPromptContext(kind, raw, {
        isProvince: true,
        viewerRole: role,
        promptRole: role,
        ...(state.board?.province?.clock?.activeRole !== undefined
          ? {
              phasingRole: state.board.province.clock.activeRole,
              activeTurnRole: state.board.province.clock.activeRole,
            }
          : {}),
      }),
      availableKinds: [...available],
    } };
  }
  readonly #notificationQueue: (QueuedNotification | { role: Role; batch: ObservationBatch })[] = [];
  #dispatchingNotifications = false;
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
    if (clonedInitial.board?.province && (clonedInitial.rng.algorithm !== "xoshiro256ss-v2" ||
        clonedInitial.rng.initializationVersion !== 3)) {
      throw new RangeError("Province sessions require a tier-specific genesis RNG");
    }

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
      templateMap.set(unit.id, resolveEffectiveUnitTemplate(unit, this.#catalog.ruleset.tier));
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
    this.#v2OrderMaps = buildManifestOrderMaps(this.#catalog);
    this.#possessionCatalogOrdinalById = new Map(
      this.#catalog.possessions.map((p, idx) => [p.id, idx] as const),
    );
    this.#possessionNonRepairableById = new Map(
      this.#catalog.possessions.map((p) => [p.id, p.nonRepairable === true] as const),
    );
    this.#initV2Streams();
    if (this.#state.board?.province) this.#captureCheckpoint();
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
        const localSeq = this.#eventPrefixDigest.visibleCountByRole[role] + staged.eventsByRole[role].length + 1;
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
        staged.eventsByRole[role].push(occurrenceState.board?.province ? this.#alias(role, entry) : entry);
        staged.beatsByRole[role].push(occurrenceState.board?.province ? this.#alias(role, beat) : beat);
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
        if ("batch" in next) {
          for (const listener of [...this.#v2SessionListenersByRole[next.role]]) {
            try {
              listener(deepCloneJson(next.batch));
            } catch {
              // A listener cannot roll back the committed update.
            }
          }
          continue;
        }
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
    if (state.board?.province) return computeStateHashV3(state, {
      barrierCommitments: barrier, eventPrefixDigest: this.#eventPrefixDigest,
    });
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
    const evidence = this.#eventPrefixDigest.lastKnownEvidenceByRole;
    return {
      ...(this.#eventPrefixDigest.lastCompactedSeq && { eventPrefixDigest: {
        ...this.#eventPrefixDigest, lastKnownEvidenceByRole: {
          insurgent: Object.values(evidence.insurgent), hegemony: Object.values(evidence.hegemony),
        } as import("./invariants.js").EventPrefixDigest["lastKnownEvidenceByRole"],
      } }),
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
      state.board?.province ? undoState : undefined,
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
      arrivalCatalog: this.#catalog,
      ...(state.board?.province !== undefined ? { aliasFn: this.#makeProvinceAliasFn(role) } : {}),
      ...(committedRoles !== undefined ? { barrierCommittedRoles: committedRoles } : {}),
      ...(seatToken !== undefined ? { seatPromptToken: seatToken } : {}),
      undoStatus,
      ...(effInitialBoard !== undefined ? { initialBoard: effInitialBoard } : {}),
      ...(effInitialGrants !== undefined ? { initialRevealGrants: effInitialGrants } : {}),
    };
  }

  #cargoGroups(role: Role, stackOrdinal: number,
    groups: readonly ObservedCargoGroupV2[]) {
    return groups.map(({ cargoUnitIds }, carrierOrdinal) => ({
      carrierHandle: this.#runtimeHandles[role].toAlias("concealedCargoCarrier",
        formatCargoCarrierRawKey(stackOrdinal, carrierOrdinal)),
      cargoUnitIds,
    }));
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
    const observed = projectStateForSide(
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
    if (!state.board?.province) return observed;
    // Reserve slot zero for transit. Only cargo-bearing stacks consume slots,
    // each requiring at least two of the 250 active units.
    let cargoSlot = 0;
    const planets = observed.planets?.map(planet => ({ ...planet, environs: planet.environs.map(env => ({
      ...env, military: env.military.map(entry => entry.kind === "concealed_stack" && entry.cargoGroups?.length
        ? { ...entry, cargoGroups: this.#cargoGroups(role, ++cargoSlot, entry.cargoGroups) } : entry),
    })) }));
    return this.#alias(role, {
      ...observed, ...(planets && { planets }), eventCursor: this.#visibleCursor(role, state),
      ...(this.#eventPrefixDigest.visibleCountByRole[role] > 0 && {
        lastKnown: projectLastKnownForRole(state.lastKnownByRole?.[role], role, this.#visibleCursor(role, state),
          state.turn, state.board, role === "hegemony" && state.board.province.hq?.mode === "relocatable_extension"
            ? { ...state.secretBase, revealed: false } : state.secretBase,
          this.#unitTemplatesById, state.revealGrants, this.#getRulesetConfig().variantFlags.keepMobileRevealed,
          this.#getRulesetConfig().visibility.possessionCountsVisible, state.revision === 0,
          this.#activeInitialBoard, this.#activeInitialRevealGrants),
      }),
      ...(observed.visiblePrompts && { visiblePrompts: observed.visiblePrompts.map(p => this.#hubPrompt(state, p)) }),
    });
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
      ...(this.#replayFloorObsSeqByRole[role] > 0 && { replayFloor: {
        obsSeq: this.#replayFloorObsSeqByRole[role], turn: this.#playbackBase[role].turn,
      } }),
    };
  }

  getEventsForRole(role: Role, afterSeq: number): readonly EventLogEntry[] {
    const events = this.#state.board?.province ? this.#retainedSeatEventsByRole : this.#projectedEventsByRole;
    return deepCloneJson(events[role].filter(entry => entry.seq > afterSeq));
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
      this.#state.board?.province ? this.#undoState : undefined,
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
      insurgent: this.#visibleCursor("insurgent", this.#state),
      hegemony: this.#visibleCursor("hegemony", this.#state),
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

      this.#syncV2Streams(CANONICAL_ROLE_ORDER);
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
    const isProvinceSubmission = this.#state.board?.province !== undefined;
    const submissionPhasingRole = isProvinceSubmission
      ? (this.#state.board?.province?.clock?.activeRole ?? this.#state.activeTurnRole)
      : this.#state.activeTurnRole;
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
        context: projectPromptContext(window.prompt.kind, window.prompt.context, {
          isProvince: isProvinceSubmission,
          viewerRole: role,
          promptRole: window.prompt.role,
          ...(submissionPhasingRole !== undefined
            ? { phasingRole: submissionPhasingRole, activeTurnRole: submissionPhasingRole }
            : {}),
        }),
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
        context: projectPromptContext(rolePrompt.kind, rolePrompt.context, {
          isProvince: isProvinceSubmission,
          viewerRole: role,
          promptRole: rolePrompt.role,
          ...(submissionPhasingRole !== undefined
            ? { phasingRole: submissionPhasingRole, activeTurnRole: submissionPhasingRole }
            : {}),
        }),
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
      const aliasedAction = clonedAction;
      // V2 exposes the role's projected province fields directly on its snapshot.
      const intentView = this.#state.board?.province
        ? { ...currentObserved, province: this.getObservedStateV2(role) }
        : currentObserved;
      if (this.#state.board?.province) {
        const available = window.mode === "single" ? window.prompt.context["availableKinds"] : undefined;
        if (Array.isArray(available) ? !available.includes(clonedAction.kind) : clonedAction.kind !== matchedPrompt.kind) {
          return makeSeatError("INVALID_ACTION");
        }
        matchedPrompt = this.#alias(role, this.#hubPrompt(this.#state,
          currentObserved.visiblePrompts?.[0] ?? matchedPrompt, clonedAction.kind));
        try { clonedAction = canonicalSubmission(aliasedAction, this.#runtimeHandles[role]); }
        catch { return makeSeatError("INVALID_ACTION"); }
      }
      const validation = this.#kernel.intents.validateIntent(
        intentView,
        matchedPrompt,
        aliasedAction,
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
      insurgent: this.#visibleCursor("insurgent", beforeState),
      hegemony: this.#visibleCursor("hegemony", beforeState),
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
        this.#visibleCursor(opponentRole, workingState) >
        beforeEventCursors[opponentRole];

      let nextUndoState = evaluateUndoAfterCommand({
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

      const phaseChanged = workingState.phase !== beforeState.phase || workingState.turn !== beforeState.turn;
      if (beforeState.board?.province) {
        const added = (workingState.events ?? []).slice(beforeState.events?.length ?? 0);
        const summary = createEmptyInterveningBarrierSummary();
        const withoutClock = (obs: ObservedState) => {
          const { phase, turnContext, turn, eventCursor, actionCount, revision, viewRevision,
            pendingDecisions, undoStatus, ...disclosures } = obs;
          return canonicalStringify(disclosures);
        };
        const blocked = evaluatePhaseRewindEligibility({
          sessionMode: this.#sessionMode, humanRole: this.#humanRole, actingRole: role,
          beforeState, afterState: workingState, hadSimultaneousWindow,
          isPhaseEndingPass: clonedAction.payload["pass"] === true && phaseChanged,
          committedActionsInPhase: this.#committedInPhase,
          hqMode: this.#getRulesetConfig().hqMode ?? "disabled",
          crossedPhases: added.map(e => e.phase), opponentPrompted: false,
          opponentViewChanged: withoutClock(prelimOppObs) !== withoutClock(this.getObservedState(opponentRole)),
          opponentEventsIncreased: added.some(e => e.visibility === opponentRole ||
            (e.visibility === "public" && !["phase.advanced", "phase.started", "phase.changed", "phase.ended"].includes(e.kind))),
          previousRewindState: this.#undoState,
          ...(transactionFlags && { transactionFlags }),
        });
        if (!blocked) {
          const rewind = recordPhaseRewindCheckpoint(workingState, {
            role, checkpointAuthoritativeRevision: beforeState.revision, targetTurn: beforeState.turn,
            targetPhase: beforeState.phase, snapshot: withoutHistory(beforeState), barrierSummary: summary,
            transitionSummary: {
              fromRevision: beforeState.revision, toRevision: nextRevision, fromPhase: beforeState.phase,
              toPhase: workingState.phase, fromTurn: beforeState.turn, toTurn: workingState.turn,
              passedDecisionKind: clonedAction.kind, eventCountDelta: added.length,
            },
          }, this.#undoState.phaseRewindCheckpoints ?? []);
          nextUndoState = { ...rewind, checkpoint: null, interveningBarrierSummary: summary };
        } else if (nextUndoState.checkpoint && !phaseChanged) {
          nextUndoState = { ...nextUndoState, checkpoint: { ...nextUndoState.checkpoint,
            state: withoutHistory(beforeState) }, interveningBarrierSummary: summary };
        } else {
          nextUndoState = { ...blocked, checkpoint: null };
        }
      }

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
      if (beforeState.board?.province) {
        this.#beforeUndoCount = nextUndoState.checkpoint ? this.#committedInPhase : 0;
        this.#beforeUndoStack = nextUndoState.checkpoint ? this.#undoState.phaseRewindCheckpoints ?? [] : [];
        this.#committedInPhase = phaseChanged ? 0 : this.#committedInPhase + 1;
        delete this.#focusedKind[role];
        const liveFrames = new Set(committedState.frameStack?.map(f => f.frameId));
        const next = committedState.activeDecisionWindow;
        if (next?.mode === "single") liveFrames.add(String(next.prompt.context["frameId"] ?? next.prompt.promptId));
        for (const key of this.#drafts[role].keys()) if (!liveFrames.has(key)) this.#drafts[role].delete(key);
      }
      this.#state = committedState;
      this.#barrierCommitments = workingBarrier;
      this.#undoState = nextUndoState;
      this.#promptTokens = nextPromptTokens;
      this.#stateHashesByRevision = stagedHashes;
      this.#commitProjectedHistory(stagedHistory);

      this.#syncV2Streams(CANONICAL_ROLE_ORDER);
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
    return this.#restoreForRole(role, expected, false);
  }

  rewindPhaseForRole<R extends Role>(role: R, expected: ViewVersion<R>): SeatResult<R> {
    return this.#restoreForRole(role, expected, true);
  }

  #retargetLineage(stack: readonly PhaseRewindCheckpoint[], state: GameState): SerializedUndoState {
    if (!stack.length) return { checkpoint: null, ...clearPhaseRewindCheckpoints("no_reversible_checkpoint") };
    const top = stack.at(-1)!;
    const transitionSummary = { ...top.transitionSummary!, toRevision: state.revision,
      eventCountDelta: state.board!.allocators.nextEventSeq - top.snapshot.board!.allocators.nextEventSeq };
    return { checkpoint: null, blockedReason: null, interveningBarrierSummary: createEmptyInterveningBarrierSummary(),
      phaseRewindCheckpoints: [...stack.slice(0, -1), { ...top, transitionSummary }] };
  }

  #rewindState(role: Role): { state: GameState; nextUndoState: SerializedUndoState } {
    const stack = this.#undoState.phaseRewindCheckpoints!;
    const cp = stack.at(-1)!;
    const restored = restoreFromPhaseRewindCheckpoint(this.#state, cp);
    const board = restored.board!;
    const seq = board.allocators.nextEventSeq;
    const revision = checkedIncrementSafeInt(restored.revision, "revision");
    const { targetTurn, targetPhase, checkpointAuthoritativeRevision: restoredCheckpointRevision } = cp;
    const state: GameState = {
      ...restored, revision,
      board: { ...board, allocators: { ...board.allocators, nextEventSeq: checkedIncrementSafeInt(seq, "nextEventSeq") } },
      viewRevisions: {
        insurgent: checkedIncrementSafeInt(this.getViewRevision("insurgent"), "viewRevisions.insurgent"),
        hegemony: checkedIncrementSafeInt(this.getViewRevision("hegemony"), "viewRevisions.hegemony"),
      },
      events: [...restored.events ?? [], {
        id: "evt_rewind_" + seq, seq, turn: targetTurn, phase: targetPhase, actorRole: role,
        visibility: "public", kind: "system.phaseRewind",
        payload: { procedureRoot: "system.phaseRewind", summary: "Rewound empty phase" },
      }],
      actionLog: [...restored.actionLog, {
        revision, turn: targetTurn, phase: targetPhase, role, action: { type: "system.phaseRewind",
          data: { restoredCheckpointRevision, clearedCount: 1, targetPhase, targetTurn } },
      }],
    };
    return { state, nextUndoState: this.#retargetLineage(stack.slice(0, -1), state) };
  }

  #restoreForRole<R extends Role>(role: R, expected: ViewVersion<R>, rewind: boolean): SeatResult<R> {
    if (this.#getAuthoritativeOutcome() !== null) {
      return makeSeatError("INVALID_ACTION");
    }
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
      !(rewind ? publicEligibility.phaseRewindAvailable : publicEligibility.available) ||
      this.#barrierCommitments !== null ||
      this.#sessionMode !== "solo" ||
      role !== this.#humanRole ||
      (!rewind && this.#undoState.checkpoint?.role !== role)
    ) {
      return makeSeatError("INVALID_ACTION");
    }

    const beforeEventCursors: Record<Role, number> = {
      insurgent: this.#visibleCursor("insurgent", this.#state),
      hegemony: this.#visibleCursor("hegemony", this.#state),
    };

    try {
      const { state: undoneState, nextUndoState: undo } = rewind
        ? this.#rewindState(role) : applyUndoCheckpoint(this.#state, this.#undoState.checkpoint!);
      const nextUndoState = !rewind && this.#beforeUndoStack.length
        ? this.#retargetLineage(this.#beforeUndoStack, undoneState) : undo;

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
        rewind ? CANONICAL_ROLE_ORDER : [role],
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

      this.#committedInPhase = rewind ? 0 : this.#beforeUndoCount;
      this.#beforeUndoStack = [];
      this.#beforeUndoCount = 0;
      this.#focusedKind = {};
      this.#syncV2Streams(rewind ? CANONICAL_ROLE_ORDER : [role]);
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
      rng: this.#state.rng.algorithm === "xoshiro128ss-v1" ? {
        algorithm: this.#state.rng.algorithm,
        initializationVersion: this.#state.rng.initializationVersion,
        seed: this.#state.rng.seed,
      } : { algorithm: this.#state.rng.algorithm, initializationVersion: this.#state.rng.initializationVersion, seed: this.#state.rng.seed },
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
              ? { ...this.#v2ActiveDecisionTokensByRole.insurgent, decisionToken: this.#formatDecisionToken("insurgent", 0) }
              : null,
          hegemony:
            this.#v2ActiveDecisionTokensByRole.hegemony !== null
              ? { ...this.#v2ActiveDecisionTokensByRole.hegemony, decisionToken: this.#formatDecisionToken("hegemony", 0) }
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

    // Stage optional V2 session continuation BEFORE mutating ANY live host field (5068396446).
    const stagedV2 =
      snapshot.v2SessionState !== undefined
        ? this.#stageV2SessionState(snapshot.v2SessionState)
        : null;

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
      insurgent: this.#visibleCursor("insurgent", candidateState),
      hegemony: this.#visibleCursor("hegemony", candidateState),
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

    if (stagedV2 !== null) {
      this.#v2EventsByRole = stagedV2.eventsByRole;
      this.#v2LatestSnapshotByRole = stagedV2.latestSnapshotByRole;
      this.#v2HandleTables.insurgent = stagedV2.handleTablesByRole.insurgent;
      this.#v2HandleTables.hegemony = stagedV2.handleTablesByRole.hegemony;
      this.#v2PromptOrdinalsByRole = stagedV2.promptOrdinalsByRole;
      this.#v2ActiveDecisionTokensByRole = stagedV2.activeDecisionTokensByRole;
      this.#v2TokenCounterByRole = stagedV2.tokenCounterByRole;
      this.#refreshDecisionTokens();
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
      // Notify V2 session subscribers for BOTH roles with the restored batch (5068566668).
      for (const role of CANONICAL_ROLE_ORDER) {
        const listeners = this.#v2SessionListenersByRole[role];
        if (listeners.size === 0) continue;
        this.#notificationQueue.push({ role, batch: this.getObservationBatch(role, 0) });
      }
    } else {
      this.#concessionOutcome = null;
      this.#v2ActiveDecisionTokensByRole = { insurgent: null, hegemony: null };
      this.#syncV2Streams(CANONICAL_ROLE_ORDER);
    }
    this.#dispatchNotifications(notifications);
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
    this.#promptTokens = this.#syncPromptTokens(this.#promptTokens, nextState, null);
    this.#syncV2Streams(CANONICAL_ROLE_ORDER);
    this.#dispatchNotifications([]);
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

    if (record.action.type === "system.phaseRewind") {
      const cp = this.#undoState.phaseRewindCheckpoints?.at(-1);
      const data = record.action.data;
      if (!cp || cp.role !== record.role || cp.targetTurn !== record.turn || cp.targetPhase !== record.phase ||
          data?.["targetPhase"] !== cp.targetPhase || data["targetTurn"] !== cp.targetTurn ||
          data["restoredCheckpointRevision"] !== cp.checkpointAuthoritativeRevision || data["clearedCount"] !== 1) {
        return { ok: false, error: "Invalid phase rewind checkpoint" };
      }
      return this.rewindPhaseForRole(record.role, this.#makeViewVersion(record.role, this.getViewRevision(record.role)));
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

    if (record.action.type === "session.concede") {
      if (record.turn !== this.#state.turn || record.phase !== this.#state.phase) {
        return { ok: false, error: "INVALID_ACTION: Concession does not match live turn and phase." };
      }
      const res = this.concede(record.role);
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
      let action = record.gameAction!;
      if (this.#state.board?.province) {
        // Replay may translate only identities already projected for this seat.
        const table = this.#runtimeHandles[record.role];
        let invalid = false;
        action = mapIds(action, id => {
          const kind = aliasKind(id);
          if (id.startsWith("vh_")) invalid = true;
          if (!kind) return id;
          const alias = table.getAlias(kind, id);
          if (!alias) invalid = true;
          return alias ?? id;
        });
        if (invalid) return { ok: false, error: "Invalid canonical replay identifier" };
      }
      const res = this.submitDecision(record.role, {
        expectedView: this.#makeViewVersion(record.role, viewRev),
        promptId: activeToken.publicToken,
        action,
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
        const normCpRng = restoreAnyRng(ctx.undoCheckpointState.rng);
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
    return deepCloneJson([...this.#archivedActions, ...this.#state.actionLog]);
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

  exportFullGenesisReplay(): ReplayRecord {
    if (this.#archivedActions.length + this.#state.actionLog.length !== this.#state.revision) {
      throw new ReplayValidationError("INVALID_SAVE", "Full replay requires continuous history from genesis");
    }
    return this.getReplayRecord();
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

  #refreshDecisionTokens(): void {
    for (const role of CANONICAL_ROLE_ORDER) {
      const internalPromptId = this.#getActiveInternalPromptId(this.#state, role, this.#barrierCommitments);
      this.#v2ActiveDecisionTokensByRole[role] = internalPromptId && !this.#getAuthoritativeOutcome() ? {
        internalPromptId, promptOrdinal: this.#v2PromptOrdinalsByRole[role],
        decisionToken: this.#formatDecisionToken(role, this.#sessionGeneration),
      } : null;
    }
  }

  #issueOpaqueDecisionToken(role: Role): string {
    this.#v2TokenCounterByRole[role] += 1;
    return this.#formatDecisionToken(role, this.#sessionGeneration);
  }

  #formatDecisionToken(role: Role, generation: number): string {
    const seatCounter = this.#v2TokenCounterByRole[role];
    // Strictly seat-local opaque token independent of peer prompts, hidden state,
    // authoritative revision, and matchSeed (5068456338).
    const prefix = role === "insurgent" ? "dt_i" : "dt_h";
    const roleSalt = role === "insurgent" ? 0x5bf03635 : 0x6c8e9cf5;
    const mixed = ((seatCounter * 0x9e3779b1) ^ roleSalt) >>> 0;
    return `${prefix}${generation ? "_g" + generation : ""}_${seatCounter}_${mixed.toString(16).padStart(8, "0")}`;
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
            .filter((u) => u.role === role && u.movedThisSegment && (u.status === "on_map" ||
              (this.#state.board?.province && (u.status === "in_orbit" || u.status === "in_drift"))))
            .map((u) => u.id)
        : undefined;
    const movedOperativeIds = Object.values(this.#state.board?.operatives ?? {})
      .filter(op => op.role === role && op.movedThisSegment)
      .map(op => op.id);
    const publicMission = this.#state.frameStack?.find(frame => frame.kind === "mission_environ");
    const mission = publicMission?.phasingRole === role ? publicMission : undefined;
    const losses = wireReq?.kind === "loss.allocate" ? this.#state.frameStack?.find(frame =>
      frame.kind === "loss_allocation" && frame.context === "military_combat" &&
      frame.environId === wireReq.context["environId"]) : undefined;
    const drawnCard = mission?.kind === "mission_environ" ? this.#state.frameStack?.find(frame =>
      frame.kind === "mission_card" && frame.environId === mission.environId) : undefined;
    const interrupted = drawnCard?.kind === "mission_card" && drawnCard.letterCursor === 0 &&
      (wireReq?.kind.startsWith("opcombat.") || wireReq?.kind === "search.respond" ||
        wireReq?.context["triggerKey"] === "combat:round_gt_1") ? drawnCard : undefined;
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
    // Purchases stay in the pool until deployment commits their entry orders.
    const staged = wireReq?.kind === "province.deployReinforcements"
      ? board?.province?.economy?.pendingPurchases?.find(batch =>
        batch && typeof batch === "object" && "role" in batch && batch.role === role &&
        !("committedEntryOrders" in batch && batch.committedEntryOrders))
      : undefined;
    const stagedIds = staged && typeof staged === "object" && "unitIds" in staged && Array.isArray(staged.unitIds)
      ? new Set(staged.unitIds) : undefined;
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
      searchResponseContext: wireReq?.kind === "search.declare" && wireReq.context["targetGroupId"]
        ? wireReq.context : wireReq?.kind === "search.respond" ? {
        ...wireReq.context,
        ...(searchFrame?.kind === "search" && { targetGroupId: searchFrame.targetGroupId }),
      } : null,
      setupPool: board && (wireReq?.kind === "setup.placeForces" ||
        (board.province && wireReq?.kind === "province.deployReinforcements")) ? Object.values(board.units)
        .filter(u => u.role === role && (wireReq.kind === "setup.placeForces" ? u.status === "pool" :
          stagedIds?.has(u.id) ?? u.status === "off_map_reserve"))
        .map(({ id, templateId, environAffinity }) => ({
          id,
          templateId,
          ...(board.province && environAffinity !== undefined ? { environAffinity } : {}),
        })) : [],
      consumedSearcherIds: [
        ...new Set([
          ...(wireReq?.kind === "search.declare" && Array.isArray(wireReq.context["consumedSearcherIds"])
            ? wireReq.context["consumedSearcherIds"] as readonly string[]
            : []),
          ...(board?.province !== undefined
            ? (board.searchersConsumedThisPhase ?? []).filter((id) => board.operatives[id]?.role === role)
            : []),
        ]),
      ],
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
      } : fire && board ? (() => {
        const table = this.#runtimeHandles[role];
        const aliasUnit = this.#makeProvinceAliasFn(role);
        const projOpts = {
          unitTemplatesById: this.#unitTemplatesById,
          ...(this.#state.revealGrants && { revealGrants: this.#state.revealGrants }),
          keepMobileRevealed: ruleset.variantFlags.keepMobileRevealed,
          currentTurn: this.#state.turn,
          isProvince: board.province !== undefined,
        };
        const transitCargoGroups =
          board.province !== undefined && role !== fire.targetRole
            ? (() => {
                const orderedCarriers = [...fire.frozenCohortUnitIds].sort(
                  (a, b) => (board.units[a]?.creationOrdinal ?? 0) - (board.units[b]?.creationOrdinal ?? 0),
                );
                const orderedUnits = Object.values(board.units).sort(
                  (a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0),
                );
                const groups: { readonly carrierHandle: string; readonly cargoUnitIds: readonly string[] }[] = [];
                let carrierOrd = 0;
                for (const carrierId of orderedCarriers) {
                  const carrier = board.units[carrierId];
                  if (!carrier) continue;
                  if (isUnitVisibleToViewer(carrier, role, this.#unitTemplatesById.get(carrier.templateId), projOpts)) {
                    continue;
                  }
                  const visibleCargo = orderedUnits
                    .filter(
                      (u) =>
                        u.status === "loaded_cargo" &&
                        u.carrierUnitId === carrierId &&
                        isUnitVisibleToViewer(u, role, this.#unitTemplatesById.get(u.templateId), projOpts),
                    )
                    .map((u) => aliasUnit(u.id, "unit"));
                  if (visibleCargo.length > 0) {
                    groups.push({
                      carrierHandle: table.toAlias(
                        "concealedCargoCarrier",
                        formatCargoCarrierRawKey(0, carrierOrd++),
                      ),
                      cargoUnitIds: visibleCargo,
                    });
                  }
                }
                return groups;
              })()
            : [];
        return {
          planetId: fire.planetId, destinationEnvironId: fire.destinationEnvironId,
          cohortCount: fire.frozenCohortUnitIds.length,
          ...(transitCargoGroups.length > 0 ? { cargoGroups: transitCargoGroups } : {}),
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
        };
      })() : null,
      // Both ceilings are public in military_combat.rolled. Never copy the peer's selection.
      lossContext: losses?.kind === "loss_allocation" && wireReq
        ? { ...wireReq.context, opposingLossCeiling: losses.lossCeiling[role === "insurgent" ? "hegemony" : "insurgent"] }
        : wireReq?.kind === "stack.overflow" || wireReq?.kind === "loss.allocate" || wireReq?.kind === "loss.allocateTransit" ? wireReq.context : null,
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
      reorganizationContext: wireReq?.kind === "ops.reorganize" ? wireReq.context : null,
      reactionContext: wireReq?.kind === "reaction.move" ? wireReq.context : null,
      operativeCombatContext: wireReq?.kind.startsWith("opcombat.") || wireReq?.kind === "event.chooseForce" ? wireReq.context : null,
      eventOptOuts: role === "insurgent" ? board?.itemRespondOptOutsByRole.insurgent.filter(k => k.startsWith("event:")) ?? [] : [],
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
        ...(drawnCard && "drawnPlanetLoyalty" in drawnCard && typeof drawnCard.drawnPlanetLoyalty === "number" &&
          { drawnPlanetLoyalty: drawnCard.drawnPlanetLoyalty }),
        ...(interrupted?.kind === "mission_card" && { interruptedCardId: interrupted.cardId }),
      } : board?.province && publicMission?.kind === "mission_environ" ? {
        environId: publicMission.environId, drawCount: publicMission.drawCount, drawLimit: publicMission.drawLimit,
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
    if (board?.province) {
      const economy = board.province.economy;
      const { visibleUnitPoolRemaining, visibleForcePointsByRole } =
        this.#computeProvinceVisiblePoolAndFp(board, role);
      const projected = projectProvinceSlice({ ...board, province: { ...board.province,
        ...(economy && { economy: { ...economy, forcePointsByRole: economy.forcePointsByRole ??
          board.forcePointsByRole ?? { insurgent: 0, hegemony: 0 } } }),
      } }, role, {
        aliasFn: this.#makeProvinceAliasFn(role),
        currentTurn: this.#state.turn,
        unitTemplatesById: this.#unitTemplatesById,
        ...(this.#state.revealGrants && { revealGrants: this.#state.revealGrants }),
        keepMobileRevealed: ruleset.variantFlags.keepMobileRevealed,
        possessionCountsVisible: ruleset.visibility.possessionCountsVisible,
        visibleUnitPoolRemaining,
        visibleForcePointsByRole,
      })!;
      const table = this.#runtimeHandles[role];
      // V2 sorts surface locations and rebuilds contacts. Preserve the legacy
      // cargo groups by location, then allocate orbital and drift slots after them.
      const surfaceCargo = new Map<string, readonly ObservedCargoGroupV2[]>();
      for (const planet of legacy.planets ?? []) for (const env of planet.environs) {
        for (const entry of env.military) {
          if (entry.kind === "concealed_stack" && entry.cargoGroups?.length) surfaceCargo.set(env.id, entry.cargoGroups);
        }
      }
      let cargoSlot = surfaceCargo.size;
      const contacts = new Set<string>();
      const military = (entries: readonly import("./projection/types.js").ObservedMilitaryEntry[],
        locationKind: ConcealedStackLocationKind, locationOrdinal: number) => entries.map(entry => {
        if (entry.kind === "revealed_unit") return entry;
        const location = { locationKind, locationOrdinal };
        const key = formatConcealedStackRawKey(location);
        contacts.add(key);
        const handle = table.getAlias("concealedStack", key) ?? table.rotateConcealedStackHandle(location, obsSeq);
        const cargoGroups = locationKind === "surface_environ" ? surfaceCargo.get(entry.environId)
          : entry.cargoGroups?.length ? this.#cargoGroups(role, ++cargoSlot, entry.cargoGroups) : undefined;
        return { ...entry, handle, firstObservedSeq: table.fromAlias(handle)!.firstObservedSeq ?? obsSeq,
          ...(cargoGroups !== undefined && cargoGroups.length > 0 ? { cargoGroups } : {}) };
      });
      let surfaceIndex = 0;
      const planets = baseV2.planets.map(p => ({ ...p, environs: p.environs.map(e => ({
        ...e, military: military(e.military, "surface_environ", surfaceIndex++),
      })) }));
      const transports = (entries: readonly { transportId: string; role: Role; damaged: boolean;
        ownerOperativeId: string | null; currentMilitaryUnitId?: string | null }[]) => entries.map(({ transportId: id, ...tr }) => ({
        ...tr, id, pendingNonRepairableReturnAtCheckpoint: board.transports[id]?.pendingNonRepairableReturnAtCheckpoint ?? false,
      }));
      const orbits = Object.fromEntries(Object.entries(projected.orbits).map(([planetId, box], ordinal) => {
        const intercepted = box.interceptionStack;
        const stack = intercepted && military(intercepted.military, "orbit_interception", ordinal);
        return [planetId, {
          planetId, military: military(box.military, "orbit_unintercepted", ordinal),
          operatives: box.operatives, transports: transports(box.transports), missionGroups: box.missionGroups,
          interceptionStack: intercepted && stack ? {
            role: intercepted.attackerRole, battleResolved: intercepted.battleResolved ?? false,
            unitCount: stack.reduce((n, u) => n + (u.kind === "revealed_unit" ? 1 : u.count), 0),
          } : null,
        }];
      }));
      const driftStacks = Object.entries(projected.driftStacks).map(([id, stack], ordinal) => ({
        id, systemId: stack.driftSystemId,
        role: stack.military[0]?.role ?? stack.operatives[0]?.role ?? stack.transports[0]?.role ?? role,
        driftState: stack.severity === "minor" ? "minor_drift" as const : "deep_drift" as const,
        enteredPlayerTurnOrdinal: stack.enteredPlayerTurnOrdinal,
        military: military(stack.military, "drift_entry", ordinal),
        operatives: stack.operatives, transports: transports(stack.transports),
      }));
      table.pruneInactiveEntries({ concealedStack: contacts });

      // Owner-only inoperative possessions (sorted by catalog ordinal).
      const inoperativePossessionIds = Object.values(board.possessions)
        .filter((p) => {
          if (p.zone !== "owned" || p.ownerOperativeId === null) return false;
          if (board.operatives[p.ownerOperativeId]?.role !== role) return false;
          return (p as { readonly inoperative?: boolean }).inoperative === true;
        })
        .map((p) => p.id)
        .sort(
          (a, b) =>
            (this.#possessionCatalogOrdinalById.get(a) ?? Number.MAX_SAFE_INTEGER) -
            (this.#possessionCatalogOrdinalById.get(b) ?? Number.MAX_SAFE_INTEGER),
        );

      // Complete owner-only itemRespondOptOutsByRole (strictly [viewerRole]).
      const itemRespondOptOutsByRole: Readonly<Partial<Record<Role, readonly string[]>>> = {
        [role]: [...(board.itemRespondOptOutsByRole[role] ?? [])],
      };

      // Owner-only pendingOffMapRoster and pendingOffMapEntryByRole (strictly [viewerRole]).
      const ownRoster = board.pendingOffMapRoster?.[role];
      const pendingOffMapRoster =
        ownRoster && (ownRoster.operativeIds.length > 0 || ownRoster.transportIds.length > 0)
          ? {
              [role]: {
                operativeIds: [...ownRoster.operativeIds],
                transportIds: [...ownRoster.transportIds],
              },
            }
          : undefined;
      const ownPendingEntry = board.province.pendingOffMapEntryByRole?.[role];
      const pendingOffMapEntryByRole =
        ownPendingEntry !== undefined ? { [role]: deepCloneJson(ownPendingEntry) } : undefined;

      // Viewer-visible-only disclosedPossessionsByRole (<= 64 entries, event-only, never from hidden GameState).
      const disclosedForViewer = this.#disclosedPossessions(role);
      const disclosedPossessionsByRole = {
        insurgent: role === "insurgent" ? disclosedForViewer : [],
        hegemony: role === "hegemony" ? disclosedForViewer : [],
      };

      const searchContinuation = this.#projectSearchContinuation(role, wireReq);
      const operativeCombatContinuation = this.#projectOperativeCombatContinuation(board, role);
      const missionSelectionContinuation = this.#projectMissionSelectionContinuation(
        board,
        role,
        wireReq,
      );

      return this.#alias(role, { ...baseV2, planets, orbits, driftStacks, hq: projected.hq,
        ...(board.province.sovereigns !== undefined && {
          sovereigns: (this.#catalog.sovereigns ?? []).flatMap(({ id, provinceId, homePlanetId, homeEnvironId }) => {
            const view = projected.sovereigns[id];
            if (!view) return [];
            const { location, status, controller, currentMilitaryUnitId, wounds } = view;
            return [{ sovereignId: id, provinceId, homePlanetId, ...(homeEnvironId && { homeEnvironId }),
              activeRole: controller, activated: status === "summoned", capturedOrRemoved: status === "removed",
              assassinated: status === "assassinated", wounds,
              ...(location.kind === "orbit" ? { planetId: location.planetId } : { environId: location.environId }),
              ...(currentMilitaryUnitId !== undefined && { attachedMilitaryUnitId: currentMilitaryUnitId }) }];
          }),
        }),
        turnSlot: board.province.clock.turnSlot, playerTurnOrdinal: board.province.clock.playerTurnOrdinal,
        withheldUnits: projected.withheldUnits, oncePerGameCreaturesUsed: board.oncePerGameCreaturesUsed,
        inoperativePossessionIds,
        itemRespondOptOutsByRole,
        searchersConsumedThisPhase: (board.searchersConsumedThisPhase ?? []).filter(
          (id) => board.operatives[id]?.role === role,
        ),
        ...(role === "hegemony" && {
          hqSearchGroupsUsedThisPhase: [...(board.hqSearchGroupsUsedThisPhase ?? [])],
          closedHqSweepEnvironIds: [...(board.closedHqSweepEnvironIds ?? [])],
        }),
        disclosedPossessionsByRole,
        searchContinuation,
        operativeCombatContinuation,
        ...(missionSelectionContinuation !== undefined ? { missionSelectionContinuation } : {}),
        ...(pendingOffMapRoster !== undefined ? { pendingOffMapRoster } : {}),
        ...(pendingOffMapEntryByRole !== undefined ? { pendingOffMapEntryByRole } : {}),
        ...(economy && { economy: {
          forcePointsByRole: projected.economy.forcePointsByRole ?? visibleForcePointsByRole,
          poolRemainingByTemplate: projected.economy.unitPoolRemaining ?? visibleUnitPoolRemaining,
          ...(projected.economy.purchasedCaps !== undefined
            ? { purchasedCaps: projected.economy.purchasedCaps }
            : {}),
        } }),
        ...(board.publicEliminatedUnitCountsByTemplate && { publicEliminatedUnitCountsByTemplate: board.publicEliminatedUnitCountsByTemplate }),
        ...(board.publicEliminatedUnitCountsByAffinity && { publicEliminatedUnitCountsByAffinity: board.publicEliminatedUnitCountsByAffinity }),
        ...(board.publicScheduledReinforcementsDeliveredByTemplate && { publicScheduledReinforcementsDeliveredByTemplate: board.publicScheduledReinforcementsDeliveredByTemplate }),
        ...(board.publicScheduledReinforcementsDeliveredByAffinity && { publicScheduledReinforcementsDeliveredByAffinity: board.publicScheduledReinforcementsDeliveredByAffinity }),
        ...(board.retiredSubstituteCountByRole && { retiredSubstituteCountByRole: board.retiredSubstituteCountByRole }),
      });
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
    this.#playbackBase = { ...snapshots };
    if (this.#state.board?.province) for (const role of CANONICAL_ROLE_ORDER) {
      this.#publicHistoryBytes[role] = encodeUtf8(canonicalStringify(snapshots[role])).length;
    }
  }

  #syncV2Streams(candidateRoles: readonly Role[], eventKind = "observation.delta"): void {
    this.#syncV2DecisionTokens();
    for (const role of candidateRoles) {
      const appended: ObservationEvent[] = [];
      let prev = this.#v2LatestSnapshotByRole[role];
      const previousTurn = prev.turn;

      // 1. Forward newly arrived role-projected domain events (5068456332) even when snapshot did not change.
      const projectedDomainEvents = this.#projectedEventsByRole[role];
      const offset = this.#eventPrefixDigest.visibleCountByRole[role];
      const alreadyForwarded = this.#v2ForwardedEventCountByRole[role] - offset;
      for (let i = alreadyForwarded; i < projectedDomainEvents.length; i += 1) {
        const entry = projectedDomainEvents[i]!;
        if (this.#state.board?.province) this.#retainedSeatEventsByRole[role].push(entry);
        const domainV2Seq = this.#nextObsSeq(role);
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
      this.#v2ForwardedEventCountByRole[role] = offset + projectedDomainEvents.length;

      // 2. Emit snapshot delta event iff observable state changed (excluding obsSeq) or explicit concession.
      const nextSeq = this.#nextObsSeq(role);
      const next = this.#projectV2Snapshot(role, nextSeq);
      if (this.#state.board?.province) {
        // A historical alias never authorizes a selection once contact is lost.
        const table = this.#runtimeHandles[role];
        const active = new Map(ALIAS_KINDS.map(kind => [kind, new Set<string>()]));
        mapIds([next, this.getObservedState(role), this.getWireDecisionRequest(role)], id => {
          const entry = table.fromAlias(id);
          if (entry) active.get(entry.kind)!.add(entry.rawKey);
          return id;
        });
        table.pruneInactiveEntries(Object.fromEntries(active));
      }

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

      if (this.#state.board?.province && appended.length) {
        if (next.turn !== previousTurn) {
          this.#lastPublicTurnStartObsSeqByRole[role] = appended.find(e => e.turn === next.turn)?.seq ?? next.obsSeq;
        }
        this.#publicHistoryBytes[role] += encodeUtf8(canonicalStringify(appended)).length - 1;
        if (next.obsSeq - this.#playbackBase[role].obsSeq >= PUBLIC_HISTORY_ROLLOVER_EVENTS ||
            this.#publicHistoryBytes[role] > PUBLIC_HISTORY_ROLLOVER_BYTES) {
          const base = this.#v2LatestSnapshotByRole[role];
          this.#playbackBase[role] = base;
          this.#publicHistoryBytes[role] = encodeUtf8(canonicalStringify(base)).length;
          this.#replayFloorObsSeqByRole[role] = base.obsSeq;
          this.#streamBaseSeqByRole[role] = base.obsSeq + 1;
          this.#retainedSeatEventsByRole[role] = [];
          this.#v2EventsByRole[role] = [];
          this.#v2DomainSeqToV2SeqByRole[role].clear();
        }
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
        this.#notificationQueue.push({ role, batch });
      }
    }
    if (this.#state.board?.province) this.#rollover();
  }

  createPlayerSession<R extends Role>(role: R): PlayerSession<R> {
    return new LocalPlayerSession<R>(this, role);
  }

  getObservedStateV2(role: Role): ObservedStateV2 {
    return deepCloneJson(this.#v2LatestSnapshotByRole[role]);
  }

  getRetainedPlaybackWindowForRole(role: Role): RetainedPlaybackWindow {
    const baseObservation = this.#playbackBase[role];
    const replayFloorObsSeq = baseObservation.obsSeq;
    return deepCloneJson({
      replayFloorObsSeq, replayFloorTurn: baseObservation.turn, baseObservation,
      latestObsSeq: this.#v2LatestSnapshotByRole[role].obsSeq,
      v2Deltas: this.#v2EventsByRole[role].filter(e => e.seq > replayFloorObsSeq),
      timelineCursorMap: Array.from(this.#v2DomainSeqToV2SeqByRole[role], ([domainEventSeq, obsSeq]) =>
        ({ domainEventSeq, obsSeq })).filter(entry => entry.obsSeq > replayFloorObsSeq),
    });
  }

  #seatBase(role: Role) {
    const table = this.#runtimeHandles[role];
    const disclosed = this.#v2LatestSnapshotByRole[role].disclosedPossessionsByRole?.[role] ?? [];
    return {
      obsSeq: this.#v2LatestSnapshotByRole[role].obsSeq,
      promptOrdinal: this.#v2PromptOrdinalsByRole[role],
      lastPublicTurnStartObsSeq: this.#lastPublicTurnStartObsSeqByRole[role],
      handleTable: this.#v2HandleTables[role].serialize(),
      aliases: ALIAS_KINDS.map(kind => ({
        kind, next: table.getNextAliasOrdinal(kind), entries: table.entriesForKind(kind),
      })),
      ...(disclosed.length > 0 ? { disclosedPossessions: deepCloneJson(disclosed) } : {}),
    };
  }

  #continuation() {
    const stack = this.#undoState.phaseRewindCheckpoints ?? [];
    return {
      undoState: this.#undoState,
      interveningAction: this.#undoState.checkpoint ? this.#state.actionLog.at(-1) : null,
      rewindTransitionSummaries: compactRewindLineageSummaries(stack.map(c => c.transitionSummary!), stack),
      barrierCommitments: this.#barrierCommitments, promptTokenState: this.#promptTokens,
      committedInPhase: this.#committedInPhase, beforeUndoCount: this.#beforeUndoCount,
      beforeUndoStack: this.#beforeUndoStack,
      humanRole: this.#humanRole, sessionMode: this.#sessionMode,
    };
  }

  #disclosedPossessions(role: Role) {
    return reduceDisclosedPossessionsFromEvents(
      this.#projectedEventsByRole[role],
      {
        nonRepairableById: this.#possessionNonRepairableById,
        catalogOrdinalById: this.#possessionCatalogOrdinalById,
      },
      this.#disclosedPossessionsBaseByRole[role],
    );
  }

  #captureCheckpoint(): void {
    const state = this.#state;
    if (!state.board?.province) return;
    let digest = this.#eventPrefixDigest;
    for (const evt of state.events ?? []) {
      digest = advanceEventPrefixDigest(digest, evt, state.eventVisibilityBySeq?.[evt.seq] ?? {});
    }
    const evidence = (role: Role) => Object.fromEntries((state.lastKnownByRole?.[role] ?? [])
      .filter(f => f.observedSeq > 0).map(f => [f.entityId, {
        entityId: f.entityId, observedSeq: f.observedSeq, observedTurn: f.observedTurn,
        occurredAtVisibility: (state.events ?? []).find(e =>
          this.#globalToLocalSeqByRole[role].get(e.seq) === f.observedSeq)?.visibility ?? role,
        attributedEnvirons: f.observedEnviron ? [f.observedEnviron] : [], corroboratedDynamicFacts: f.disclosedFacts,
      }]));
    this.#eventPrefixDigest = {
      ...digest, lastCompactedSeq: state.board.allocators.nextEventSeq - 1,
      lastKnownEvidenceByRole: { insurgent: evidence("insurgent"), hegemony: evidence("hegemony") },
    };
    this.#checkpoint = retainProvinceCheckpoint({
      checkpointBaseState: deepCloneJson(withoutHistory(state)), checkpointBaseContinuation: this.#continuation(),
      eventPrefixDigest: this.#eventPrefixDigest,
      seatStreamBasesByRole: { insurgent: this.#seatBase("insurgent"), hegemony: this.#seatBase("hegemony") },
    });
    this.#archivedActions.push(...state.actionLog);
    this.#state = withoutHistory(state);
    this.#projectedEventCount = 0;
    this.#eventVisibilityBySeq = {};
    for (const role of CANONICAL_ROLE_ORDER) {
      this.#disclosedPossessionsBaseByRole[role] = this.#disclosedPossessions(role);
      this.#projectedEventsByRole[role] = [];
      this.#projectedBeatsByRole[role] = [];
      this.#v2ForwardedEventCountByRole[role] = digest.visibleCountByRole[role];
      const retained = digest.retainedCausalSeqsByRole[role];
      this.#globalToLocalSeqByRole[role] = new Map(retained.map((seq, i) =>
        [seq, digest.visibleCountByRole[role] - retained.length + i + 1]));
    }
  }

  #recentSuffix(): readonly RecordedAction[] {
    const count = this.#state.revision - (this.#checkpoint?.revision ?? 0);
    return count ? this.#state.actionLog.slice(-count) : [];
  }

  #rollover(): void {
    const suffix = this.#recentSuffix();
    if (!this.#state.revision || suffix.length >= RECENT_ACTION_SUFFIX_MAX_ACTIONS ||
        encodeUtf8(canonicalStringify(suffix)).length > RECENT_ACTION_SUFFIX_MAX_BYTES) {
      this.#captureCheckpoint();
    }
  }

  exportScv3Save(options: HostSaveOptions): string {
    const header = ("header" in options ? options.header : {
      slotId: options.slotId, publicationId: options.publicationId, generation: options.generation,
    }) as Scv3SaveHeaderInput;
    if (!this.#state.board?.province) {
      return encodeScv3SaveEnvelope({ tierBodyKind: "star_system_full_genesis", header,
        scv2Blob: options.scv2Blob ?? wrapLegacy(this.exportSave()) });
    }
    const role = options.viewerRole ?? this.#humanRole;
    const playback = this.getRetainedPlaybackWindowForRole(role);
    return encodeScv3SaveEnvelope({
      tierBodyKind: "province_checkpoint_suffix", header, ...this.#checkpoint!.expand(),
      publicPayload: deflateRaw(encodeUtf8(canonicalStringify(playback))),
      agentContinuation: this.#agentContinuation ?? null, recentActionSuffix: this.#recentSuffix(),
      terminalUndoStateHash: computeCanonicalHash(this.#undoState),
      terminalAuthoritativeStateHash: this.getStateHash(),
    });
  }

  #installSeatBase(role: Role, base: SeatBase): void {
    saveCheck(base.handleTable.role === role && Number.isSafeInteger(base.obsSeq) && base.obsSeq >= 0 &&
      Number.isSafeInteger(base.promptOrdinal) && base.promptOrdinal >= 0);
    const table = new RuntimeHandles(role);
    for (const { kind, next, entries } of base.aliases) {
      table._setNextOrdinal(kind, next);
      for (const entry of entries) {
        saveCheck(entry.kind === kind && entry.aliasOrdinal < next);
        table._restoreDirectEntry(entry);
      }
    }
    this.#runtimeHandles[role] = table;
    this.#v2HandleTables[role] = EphemeralHandleTable.restore(base.handleTable);
    this.#disclosedPossessionsBaseByRole[role] = base.disclosedPossessions
      ? deepCloneJson(base.disclosedPossessions)
      : [];
    this.#v2PromptOrdinalsByRole[role] = base.promptOrdinal;
    this.#v2TokenCounterByRole[role] = base.promptOrdinal;
    this.#lastPublicTurnStartObsSeqByRole[role] = base.lastPublicTurnStartObsSeq;
    this.#v2ForwardedEventCountByRole[role] = this.#eventPrefixDigest.visibleCountByRole[role];
    const retained = this.#eventPrefixDigest.retainedCausalSeqsByRole[role];
    this.#globalToLocalSeqByRole[role] = new Map(retained.map((seq, i) =>
      [seq, this.#eventPrefixDigest.visibleCountByRole[role] - retained.length + i + 1]));
    this.#streamBaseSeqByRole[role] = base.obsSeq + 1;
    this.#replayFloorObsSeqByRole[role] = base.obsSeq;
    this.#v2EventsByRole[role] = [];
  }

  #adoptSandbox(sandbox: LocalGameHost, agent: unknown): void {
    const generation = checkedIncrementSafeInt(this.#sessionGeneration, "sessionGeneration");
    const notifications = CANONICAL_ROLE_ORDER.map(role => ({ role, update: {
      view: sandbox.#makeViewVersion(role, sandbox.getViewRevision(role), generation),
      observed: sandbox.getObservedState(role), beats: [],
    } }));
    this.#sessionGeneration = generation;
    this.#agentContinuation = (agent ?? undefined) as Readonly<Record<string, unknown>> | undefined;
    this.#checkpoint = sandbox.#checkpoint!;
    this.#commitProjectedHistory(sandbox.#cloneProjectedHistory());
    this.#retainedSeatEventsByRole = sandbox.#retainedSeatEventsByRole;
    this.#archivedActions = sandbox.#archivedActions;
    this.#publicHistoryBytes = sandbox.#publicHistoryBytes;
    this.#state = sandbox.#state;
    this.#stateHashesByRevision = sandbox.#stateHashesByRevision;
    this.#barrierCommitments = sandbox.#barrierCommitments;
    this.#undoState = sandbox.#undoState;
    this.#promptTokens = sandbox.#promptTokens;
    this.#committedInPhase = sandbox.#committedInPhase;
    this.#beforeUndoCount = sandbox.#beforeUndoCount;
    this.#beforeUndoStack = sandbox.#beforeUndoStack;
    this.#eventPrefixDigest = sandbox.#eventPrefixDigest;
    this.#runtimeHandles = sandbox.#runtimeHandles;
    this.#streamBaseSeqByRole = sandbox.#streamBaseSeqByRole;
    this.#replayFloorObsSeqByRole = sandbox.#replayFloorObsSeqByRole;
    this.#importedViewerObsSeqByRole = sandbox.#importedViewerObsSeqByRole;
    this.#lastPublicTurnStartObsSeqByRole = sandbox.#lastPublicTurnStartObsSeqByRole;
    this.#disclosedPossessionsBaseByRole = sandbox.#disclosedPossessionsBaseByRole;
    this.#frozenPublicPoolByViewer = sandbox.#frozenPublicPoolByViewer;
    this.#frozenPublicFpByViewer = sandbox.#frozenPublicFpByViewer;
    this.#playbackBase = sandbox.#playbackBase;
    this.#v2EventsByRole = sandbox.#v2EventsByRole;
    this.#v2LatestSnapshotByRole = sandbox.#v2LatestSnapshotByRole;
    this.#v2PromptOrdinalsByRole = sandbox.#v2PromptOrdinalsByRole;
    this.#v2ForwardedEventCountByRole = sandbox.#v2ForwardedEventCountByRole;
    this.#v2DomainSeqToV2SeqByRole = sandbox.#v2DomainSeqToV2SeqByRole;
    this.#concessionOutcome = sandbox.#concessionOutcome;
    this.#drafts = sandbox.#drafts;
    this.#draftOrdinal = sandbox.#draftOrdinal;
    this.#focusedKind = {};
    this.#v2TokenCounterByRole = sandbox.#v2TokenCounterByRole;
    this.#refreshDecisionTokens();
    for (const role of CANONICAL_ROLE_ORDER) {
      this.#v2HandleTables[role] = sandbox.#v2HandleTables[role];
      if (this.#v2SessionListenersByRole[role].size) {
        this.#notificationQueue.push({ role, batch: this.getObservationBatch(role, 0) });
      }
    }
    this.#dispatchNotifications(notifications);
  }

  importScv3Save(text: string): void {
    const decoded = decodeScv3SaveEnvelope(text);
    if (decoded.tierBodyKind === "star_system_full_genesis") {
      saveCheck(!this.#state.board?.province);
      this.importSave(unwrapLegacy(decoded.scv2Blob));
      return;
    }
    const base = decoded.checkpointBaseState;
    const cp = decoded.checkpointBaseContinuation as unknown as CheckpointContinuation;
    saveCheck(this.#state.board?.province && base.board?.province && base.campaignId === this.#state.campaignId &&
      base.scenarioId === this.#state.scenarioId && base.campaignFingerprint === this.#state.campaignFingerprint &&
      base.rulesFingerprint === this.#state.rulesFingerprint && cp.humanRole === this.#humanRole &&
      cp.sessionMode === this.#sessionMode && base.rng.algorithm === "xoshiro256ss-v2" &&
      base.rng.initializationVersion === 3 && !base.events?.length &&
      decoded.eventPrefixDigest.lastCompactedSeq === base.board.allocators.nextEventSeq - 1);
    const sandbox = new LocalGameHost(base, this.#buildSandboxHostOptions(this.getReplayHeader()));
    sandbox.#eventPrefixDigest = decoded.eventPrefixDigest;
    sandbox.#checkpoint = retainProvinceCheckpoint({ checkpointBaseState: base, checkpointBaseContinuation: decoded.checkpointBaseContinuation,
      eventPrefixDigest: decoded.eventPrefixDigest, seatStreamBasesByRole: decoded.seatStreamBasesByRole });
    sandbox.#state = base;
    sandbox.#undoState = cp.undoState;
    sandbox.#barrierCommitments = cp.barrierCommitments;
    sandbox.#promptTokens = cp.promptTokenState;
    sandbox.#committedInPhase = cp.committedInPhase;
    sandbox.#beforeUndoCount = cp.beforeUndoCount;
    sandbox.#beforeUndoStack = cp.beforeUndoStack;
    sandbox.#stateHashesByRevision = { [base.revision]: decoded.checkpointBaseHash };
    sandbox.#activeInitialBoard = this.#activeInitialBoard;
    sandbox.#activeInitialRevealGrants = this.#activeInitialRevealGrants;
    if (cp.barrierCommitments) {
      const w = base.activeDecisionWindow;
      saveCheck(w?.mode === "simultaneous" && w.barrierId === cp.barrierCommitments.barrierId &&
        Object.keys(cp.barrierCommitments.actions).length === 1 && !isBarrierComplete(cp.barrierCommitments, w));
    }
    saveCheck(checkStateInvariants(base, sandbox.#buildInvariantCheckOptions()).ok);
    for (const role of CANONICAL_ROLE_ORDER) {
      saveCheck((cp.promptTokenState.activeTokenByRole[role]?.internalPromptId ?? null) ===
        sandbox.#getActiveInternalPromptId(base, role, cp.barrierCommitments));
      sandbox.#installSeatBase(role, decoded.seatStreamBasesByRole[role] as SeatBase);
    }
    sandbox.#refreshDecisionTokens();
    for (const role of CANONICAL_ROLE_ORDER) {
      const snapshot = sandbox.#projectV2Snapshot(role, sandbox.#replayFloorObsSeqByRole[role]);
      sandbox.#playbackBase[role] = sandbox.#v2LatestSnapshotByRole[role] = snapshot;
      sandbox.#publicHistoryBytes[role] = encodeUtf8(canonicalStringify(snapshot)).length;
    }
    for (const action of decoded.recentActionSuffix) saveCheck(sandbox.replayRecordedAction(action).ok);
    saveCheck(sandbox.getStateHash() === decoded.terminalAuthoritativeStateHash &&
      computeCanonicalHash(sandbox.#undoState) === decoded.terminalUndoStateHash);
    const inflated = inflateRawExact(decoded.publicPayload, 4 * 1024 * 1024);
    saveCheck(inflated.bytesRead === decoded.publicPayload.length);
    const playback = JSON.parse(decodeText(inflated.data)) as RetainedPlaybackWindow;
    const viewer = playback.baseObservation.viewerRole;
    saveCheck(CANONICAL_ROLE_ORDER.includes(viewer) && playback.latestObsSeq === sandbox.#v2LatestSnapshotByRole[viewer].obsSeq &&
      playback.baseObservation.obsSeq === playback.replayFloorObsSeq &&
      playback.v2Deltas.every((e, i) => e.seq === playback.replayFloorObsSeq + i + 1) &&
      canonicalStringify(foldObservations(playback.baseObservation, playback.v2Deltas)) ===
        canonicalStringify(sandbox.#v2LatestSnapshotByRole[viewer]));
    sandbox.#playbackBase[viewer] = playback.baseObservation;
    sandbox.#publicHistoryBytes[viewer] = encodeUtf8(canonicalStringify(playback.baseObservation)).length +
      encodeUtf8(canonicalStringify(playback.v2Deltas)).length - 2;
    sandbox.#replayFloorObsSeqByRole[viewer] = playback.replayFloorObsSeq;
    sandbox.#streamBaseSeqByRole[viewer] = playback.replayFloorObsSeq + 1;
    sandbox.#v2EventsByRole[viewer] = [...playback.v2Deltas];
    sandbox.#v2DomainSeqToV2SeqByRole[viewer] = new Map(playback.timelineCursorMap.map(m => [m.domainEventSeq, m.obsSeq]));
    // The playback window can reach further back than the replayed private suffix.
    const domainSeqByObs = new Map(playback.timelineCursorMap.map(m => [m.obsSeq, m.domainEventSeq]));
    sandbox.#retainedSeatEventsByRole[viewer] = playback.timelineCursorMap.map(({ domainEventSeq, obsSeq }) => {
      const event = playback.v2Deltas[obsSeq - playback.replayFloorObsSeq - 1];
      saveCheck(event && event.seq === obsSeq && Number.isSafeInteger(domainEventSeq) && domainEventSeq > 0);
      const { actorRole, summary, ...data } = event.body;
      saveCheck(typeof summary === "string" && (actorRole === null || actorRole === "insurgent" || actorRole === "hegemony"));
      return { seq: domainEventSeq, turn: event.turn, phase: event.phase, kind: event.kind, actorRole, summary, data,
        causalParentSeq: event.causeSeq === undefined ? null : domainSeqByObs.get(event.causeSeq) ?? null };
    });
    sandbox.#importedViewerObsSeqByRole[viewer] = playback.latestObsSeq;
    this.#adoptSandbox(sandbox, decoded.agentContinuation);
  }

  getObservationBatch(role: Role, fromSeq = 0): ObservationBatch {
    const events = this.#v2EventsByRole[role];
    const clampedFrom = Math.max(0, Math.floor(fromSeq));
    const imported = this.#importedViewerObsSeqByRole[role];
    if (fromSeq < this.#replayFloorObsSeqByRole[role] || (imported !== null && fromSeq <= imported) ||
        fromSeq < this.#lastPublicTurnStartObsSeqByRole[role]) {
      const snapshot = this.getObservedStateV2(role);
      return { role, fromSeq: snapshot.obsSeq, toSeq: snapshot.obsSeq, snapshot,
        events: [{ seq: snapshot.obsSeq, turn: snapshot.turn, phase: snapshot.phase,
          kind: "resync_snapshot", body: { snapshot: deepCloneJson(snapshot) } }] };
    }
    const slice = events.filter((e) => e.seq >= clampedFrom);
    const toSeq = this.#nextObsSeq(role) - 1;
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
    if (this.#state.board?.province) {
      const phasingRole = this.#state.board.province.clock.activeRole;
      const visible = this.#hubPrompt(this.#state, { ...prompt,
        context: projectPromptContext(prompt.kind, context, {
          isProvince: true,
          viewerRole: role,
          promptRole: role,
          phasingRole,
          activeTurnRole: phasingRole,
        }) });
      return { promptOrdinal: tokenInfo.promptOrdinal, decisionToken: tokenInfo.decisionToken,
        kind: visible.kind, deadlinePhase: this.#state.phase, context: this.#alias(role, visible.context),
        ...(visible.draftResumeKey && { draftResumeKey: visible.draftResumeKey }) };
    }
    return {
      promptOrdinal: tokenInfo.promptOrdinal,
      decisionToken: tokenInfo.decisionToken,
      kind: prompt.kind,
      deadlinePhase: this.#state.phase,
      context: projectPromptContext(prompt.kind, context, {
        isProvince: false,
        viewerRole: role,
        promptRole: role,
      }),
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

    const beforeSeq = this.#nextObsSeq(role);
    const res = this.submitDecision(role, {
      expectedView: this.#makeViewVersion(role, this.getViewRevision(role), this.#sessionGeneration),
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
    const province = this.#state.board?.province;
    const score = province && this.#kernel?.evaluateProvinceVictory?.(this.#state);
    const outcome: GameOutcome = {
      winner,
      reason: "concession",
      insurgentVp: 0,
      vpThreshold: this.#catalog.victorySchedule.vpThreshold,
      ...(province && {
        ...(score && {
          insurgentVp: score.insurgentVp, vpThreshold: score.vpThreshold,
          ...(score.terminalCapturedCountsByRole && { terminalCapturedCountsByRole: score.terminalCapturedCountsByRole }),
          ...(score.terminalScoreContributions && { terminalScoreContributions: {
            worlds: 0, captives: 0, losses: 0, intelligence: 0, ...score.terminalScoreContributions,
          } }),
        }), endedAtPhase: province.clock.phase, endedAtTurn: province.clock.gameTurn,
        endedAtTurnSlot: province.clock.turnSlot, endedAtActiveTurnRole: province.clock.activeRole,
      }),
      turn: this.#state.turn,
    };

    const nextRevision = checkedIncrementSafeInt(this.#state.revision, "revision");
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
    if (nextBoard?.province) {
      nextBoard = { ...normalizeConcededBoard(nextBoard), activeTurnPhase: "game_over", outcome };
    } else if (nextBoard !== undefined) {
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
      insurgent: this.#visibleCursor("insurgent", this.#state),
      hegemony: this.#visibleCursor("hegemony", this.#state),
    };
    const beforeSeq = this.#nextObsSeq(role);
    if (province) {
      if (!checkStateInvariants(nextState, this.#buildInvariantCheckOptions()).ok) {
        return { ok: false, code: "ENGINE_FAULT", message: STATIC_SESSION_ERROR_MESSAGES.ENGINE_FAULT };
      }
      this.#beforeUndoStack = [];
      this.#beforeUndoCount = this.#committedInPhase = 0;
      this.#focusedKind = {};
      this.#drafts.insurgent.clear();
      this.#drafts.hegemony.clear();
    }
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

    const { notifications } = this.#stageNotifications(
      CANONICAL_ROLE_ORDER, this.#cloneProjectedHistory(), beforeEventCursors,
      { insurgent: this.#projectFor(nextState, "insurgent", null, this.#undoState),
        hegemony: this.#projectFor(nextState, "hegemony", null, this.#undoState) },
      nextState.viewRevisions!, this.#sessionGeneration,
    );
    this.#syncV2Streams(CANONICAL_ROLE_ORDER, "game.conceded");
    const batch = this.getObservationBatch(role, beforeSeq);
    this.#dispatchNotifications(notifications);

    return {
      ok: true,
      outcome: deepCloneJson(outcome),
      batch,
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
    const province = this.#state.board?.province;
    const hq = province?.hq;
    const live = hq && "locationEnvironId" in hq ? hq : null;
    return {
      authorized: true,
      outcome: deepCloneJson(outcome),
      secretBaseLocationId: province ? live?.locationEnvironId ?? null : this.#state.secretBase.locationId,
      secretBaseRevealed: province ? live?.hqRevealed ?? false : this.#state.secretBase.revealed,
      ...(province && { provinceDisclosure: { hqHistory: deepCloneJson(live?.hegemonyImmutableFacts ?? []) } }),
      totalAuthoritativeActions: this.#state.revision,
    };
  }

  subscribeSession(role: Role, listener: (batch: ObservationBatch) => void): () => void {
    this.#v2SessionListenersByRole[role].add(listener);
    return () => {
      this.#v2SessionListenersByRole[role].delete(listener);
    };
  }
}
