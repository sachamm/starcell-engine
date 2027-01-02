import type { ActionErrorCode, GameAction } from "./actions.js";
import type { PublicCatalog } from "./catalog.js";
import type { DecisionKind, VisiblePrompt } from "./decisions.js";
import type { EventLogEntry } from "./events.js";
import type { PromptId, Role } from "./ids.js";
import type { ObservationEvent, ObservedStateV2 } from "./observation.js";
import type { PresentationBeat, Preview, PublicReason } from "./presentation.js";
import type { ObservedState } from "./projection/types.js";
import type { UndoBarrierReason, UndoStatus } from "./undo.js";

/**
 * Browser-safe bound-seat client boundary (Solo vs. AI & Remote PvP; no hotseat).
 * Never imports authoritative GameState, RNG, replay internals, or LocalGameHost.
 */

export interface OpaqueSaveBlob {
  readonly formatVersion: 1;
  readonly encoded: string;
  readonly checksum: string;
}

export interface ViewVersion<R extends Role = Role> {
  readonly role: R;
  readonly revision: number;
  readonly sessionGeneration?: number;
}

export interface DecisionSubmission<R extends Role = Role> {
  readonly expectedView: ViewVersion<R>;
  readonly promptId: PromptId;
  readonly action: GameAction;
}

export interface ViewUpdate<R extends Role = Role> {
  readonly view: ViewVersion<R>;
  readonly observed: ObservedState;
  readonly beats: readonly PresentationBeat[];
}

export interface RoleView<R extends Role = Role> {
  readonly view: ViewVersion<R>;
  readonly observed: ObservedState;
  readonly catalog: PublicCatalog;
  readonly replayFloor?: { readonly obsSeq: number; readonly turn: number };
}

export interface RetainedPlaybackWindow {
  readonly replayFloorObsSeq: number;
  readonly replayFloorTurn: number;
  readonly latestObsSeq: number;
  readonly baseObservation: ObservedStateV2;
  readonly v2Deltas: readonly ObservationEvent[];
  readonly timelineCursorMap: readonly { readonly domainEventSeq: number; readonly obsSeq: number }[];
}

export interface ProvinceRoleView<R extends Role = Role> extends RoleView<R> {
  readonly observedV2: ObservedStateV2;
}

export type SeatResult<R extends Role = Role> =
  | {
      readonly ok: true;
      readonly view: ViewVersion<R>;
      readonly observed: ObservedState;
      readonly beats: readonly PresentationBeat[];
    }
  | {
      readonly ok: false;
      readonly code: ActionErrorCode;
      readonly message: string;
    };

export type SeatSubmitResult<R extends Role = Role> =
  | SeatResult<R>
  | { readonly ok: true; readonly awaitingPeer: true };

export interface SeatClient<R extends Role> {
  readonly role: R;
  getView(): Promise<RoleView<R>>;
  submit(cmd: DecisionSubmission<R>): Promise<SeatSubmitResult<R>>;
  focusHubTab?(kind: DecisionKind): Promise<boolean> | boolean;
  getEvents(afterSeq: number): Promise<readonly EventLogEntry[]>;
  getUndoStatus(): Promise<UndoStatus>;
  undo(expected: ViewVersion<R>): Promise<SeatResult<R>>;
  rewindPhase?(expected: ViewVersion<R>): Promise<SeatResult<R>>;
  getRetainedPlaybackWindow?(): Promise<RetainedPlaybackWindow>;
  subscribe(listener: (update: ViewUpdate<R>) => void): () => void;
}

/**
 * Local-session persistence client only; never exposed to AI or remote PvP clients.
 */
export interface SessionStorageClient {
  exportSave(): Promise<OpaqueSaveBlob>;
  importSave(blob: OpaqueSaveBlob): Promise<void>;
}

export type {
  ActionErrorCode,
  DecisionKind,
  EventLogEntry,
  GameAction,
  ObservedState,
  PresentationBeat,
  Preview,
  PromptId,
  PublicCatalog,
  PublicReason,
  Role,
  UndoBarrierReason,
  UndoStatus,
  VisiblePrompt,
};
