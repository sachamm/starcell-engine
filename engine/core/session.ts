/**
 * Phase 3.0 Seat-Bound `PlayerSession<R>`, `WireDecisionRequest`, Opaque `decisionToken`,
 * Uniform Simultaneous Barrier Error Codes, and Authoritative `Concede` + Post-Match Disclosure.
 *
 * Strictly browser-safe & AI-safe: never imports authoritative `GameState`, host RNG,
 * `LocalGameHost`, or Node built-ins.
 */

import type { GameAction } from "./actions.js";
import type { DecisionKind } from "./decisions.js";
import type { GameOutcome } from "./frames.js";
import type { Role } from "./ids.js";
import type { ObservationBatch, ObservedHqImmutableFactV2, ObservedStateV2 } from "./observation.js";

/**
 * Uniform V2 session error codes.
 * Intentionally omits `STALE_REVISION` so simultaneous commitment barriers cannot be
 * probed for peer commitment timing or hidden opponent activity.
 */
export type SessionErrorCode =
  | "INVALID_DECISION_TOKEN"
  | "INVALID_ACTION"
  | "MATCH_TERMINATED"
  | "ENGINE_FAULT";

/**
 * Wire-level decision request delivered strictly to the owning seat's transport/worker.
 *
 * SECURITY:
 * - `decisionToken` is an opaque per-prompt host token independent of hidden state.
 * - `decisionToken` MUST NEVER be sent to the peer seat, DOM, ARIA, URLs, logs,
 *   AI decision reasoning, or `AgentRng` derivation.
 */
export interface WireDecisionRequest {
  readonly promptOrdinal: number;
  readonly decisionToken: string;
  readonly kind: DecisionKind;
  readonly deadlinePhase: string;
  readonly context: Readonly<Record<string, unknown>>;
  readonly draftResumeKey?: string;
}

export interface SessionDecisionSubmission {
  readonly decisionToken: string;
  readonly action: GameAction;
}

export type SessionResult =
  | {
      readonly ok: true;
      readonly batch: ObservationBatch;
    }
  | {
      readonly ok: false;
      readonly code: SessionErrorCode;
      readonly message: string;
    };

export type SessionSubmitResult =
  | SessionResult
  | { readonly ok: true; readonly awaitingPeer: true };

export type ConcedeResult =
  | {
      readonly ok: true;
      readonly outcome: GameOutcome;
      readonly batch: ObservationBatch;
    }
  | {
      readonly ok: false;
      readonly code: SessionErrorCode;
      readonly message: string;
    };

/**
 * Separately authorized post-match hidden-state disclosure payload.
 * Unlocked ONLY after authoritative terminal confirmation (`outcome !== null`).
 */
export interface PostMatchDisclosurePayload {
  readonly authorized: true;
  readonly outcome: GameOutcome;
  readonly secretBaseLocationId: string | null;
  readonly secretBaseRevealed: boolean;
  readonly totalAuthoritativeActions: number;
  readonly provinceDisclosure?: {
    readonly hqHistory: readonly ObservedHqImmutableFactV2[];
    readonly aiBeliefDiagnostics?: Readonly<Record<string, unknown>>;
  };
}

/**
 * Seat-bound V2 session interface wrapping observation streams, opaque-token decision
 * submission, authoritative concession, and post-match disclosure gating.
 */
export interface PlayerSession<R extends Role = Role> {
  readonly role: R;
  getSnapshot(): Promise<ObservedStateV2>;
  getObservationBatch(fromSeq?: number): Promise<ObservationBatch>;
  getActiveDecision(): Promise<WireDecisionRequest | null>;
  submitDecision(submission: SessionDecisionSubmission): Promise<SessionSubmitResult>;
  concede(): Promise<ConcedeResult>;
  getPostMatchDisclosure(): Promise<PostMatchDisclosurePayload | null>;
  subscribe(listener: (batch: ObservationBatch) => void): () => void;
}
