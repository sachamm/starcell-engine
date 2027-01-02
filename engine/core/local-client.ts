import type {
  DecisionKind,
  DecisionSubmission,
  EventLogEntry,
  OpaqueSaveBlob,
  Role,
  RoleView,
  SeatClient,
  SeatResult,
  SessionStorageClient,
  UndoStatus,
  ViewUpdate,
  ViewVersion,
} from "./client.js";
import type { LocalGameHost } from "./host.js";
import type { ObservationBatch, ObservedStateV2 } from "./observation.js";
import type {
  ConcedeResult,
  PlayerSession,
  PostMatchDisclosurePayload,
  SessionDecisionSubmission,
  SessionResult,
  WireDecisionRequest,
} from "./session.js";

/**
 * Bound-seat client for a single role `R` (Solo vs. AI or local harness).
 * Strictly enforces role binding: callers can never inspect opponent views,
 * host saves, authoritative revisions, or raw GameState.
 */
export class LocalSeatClient<R extends Role> implements SeatClient<R> {
  readonly #role: R;
  readonly #host: LocalGameHost;

  constructor(host: LocalGameHost, role: R) {
    this.#host = host;
    this.#role = role;
  }

  get role(): R {
    return this.#role;
  }

  async getView(): Promise<RoleView<R>> {
    return this.#host.getRoleView(this.#role);
  }

  async submit(cmd: DecisionSubmission<R>): Promise<SeatResult<R>> {
    return this.#host.submitDecision(this.#role, cmd);
  }

  async focusHubTab(kind: DecisionKind): Promise<boolean> {
    return this.#host.focusHubTab(this.#role, kind);
  }

  async getEvents(afterSeq: number): Promise<readonly EventLogEntry[]> {
    return this.#host.getEventsForRole(this.#role, afterSeq);
  }

  async getUndoStatus(): Promise<UndoStatus> {
    return this.#host.getUndoStatusForRole(this.#role);
  }

  async undo(expected: ViewVersion<R>): Promise<SeatResult<R>> {
    return this.#host.undoForRole(this.#role, expected);
  }

  async rewindPhase(expected: ViewVersion<R>): Promise<SeatResult<R>> {
    return this.#host.rewindPhaseForRole(this.#role, expected);
  }

  async getRetainedPlaybackWindow() {
    return this.#host.getRetainedPlaybackWindowForRole(this.#role);
  }

  subscribe(listener: (update: ViewUpdate<R>) => void): () => void {
    return this.#host.subscribeRole(this.#role, listener);
  }
}

/**
 * Local-session persistence client wrapping authoritative save export/import.
 * Never exposed to AI agents or remote PvP clients.
 */
export class LocalSessionStorageClient implements SessionStorageClient {
  readonly #host: LocalGameHost;

  constructor(host: LocalGameHost) {
    this.#host = host;
  }

  async exportSave(): Promise<OpaqueSaveBlob> {
    return this.#host.exportSave();
  }

  async importSave(blob: OpaqueSaveBlob): Promise<void> {
    this.#host.importSave(blob);
  }
}

export function createLocalSeatClient<R extends Role>(
  host: LocalGameHost,
  role: R,
): SeatClient<R> {
  return new LocalSeatClient<R>(host, role);
}

export function createLocalSessionStorageClient(host: LocalGameHost): SessionStorageClient {
  return new LocalSessionStorageClient(host);
}

/**
 * Seat-bound V2 `PlayerSession<R>` wrapping `LocalGameHost` with opaque `decisionToken`s,
 * gap-free `ObservationBatch` streams, authoritative `concede()`, and post-match disclosure gating.
 */
export class LocalPlayerSession<R extends Role> implements PlayerSession<R> {
  readonly #role: R;
  readonly #host: LocalGameHost;

  constructor(host: LocalGameHost, role: R) {
    this.#host = host;
    this.#role = role;
  }

  get role(): R {
    return this.#role;
  }

  async getSnapshot(): Promise<ObservedStateV2> {
    return this.#host.getObservedStateV2(this.#role);
  }

  async getObservationBatch(fromSeq = 0): Promise<ObservationBatch> {
    return this.#host.getObservationBatch(this.#role, fromSeq);
  }

  async getActiveDecision(): Promise<WireDecisionRequest | null> {
    return this.#host.getWireDecisionRequest(this.#role);
  }

  async submitDecision(submission: SessionDecisionSubmission): Promise<SessionResult> {
    return this.#host.submitSessionDecision(this.#role, submission);
  }

  async concede(): Promise<ConcedeResult> {
    return this.#host.concede(this.#role);
  }

  async getPostMatchDisclosure(): Promise<PostMatchDisclosurePayload | null> {
    return this.#host.getPostMatchDisclosure(this.#role);
  }

  subscribe(listener: (batch: ObservationBatch) => void): () => void {
    return this.#host.subscribeSession(this.#role, listener);
  }
}

export function createLocalPlayerSession<R extends Role>(
  host: LocalGameHost,
  role: R,
): PlayerSession<R> {
  return new LocalPlayerSession<R>(host, role);
}
