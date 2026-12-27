import type { RecordedAction } from "./actions.js";
import type { DecisionWindow, PendingDecision } from "./decisions.js";
import type { DomainEvent, LastKnownSnapshot, RevealGrant } from "./events.js";
import type { ResolutionFrame } from "./frames.js";
import type { CardId, Role } from "./ids.js";
import type { SeededRngState } from "./rng.js";

export interface SecretBaseState {
  readonly locationId: string | null;
  readonly revealed: boolean;
}

export interface DeckZonesState {
  readonly drawPile: readonly CardId[];
  readonly discardPile: readonly CardId[];
  readonly resolving: readonly CardId[];
  readonly reservedBonusBatches: Readonly<Record<string, readonly CardId[]>>;
}

/**
 * Authoritative host-only state.
 * Must NEVER be imported by or passed directly to UI or PlayerAgent implementations.
 */
export interface GameState {
  readonly campaignId: string;
  readonly scenarioId: string;
  readonly revision: number;
  readonly turn: number;
  readonly phase: string;
  readonly rng: SeededRngState;
  readonly pendingDecisions: readonly PendingDecision[];
  readonly secretBase: SecretBaseState;
  readonly actionLog: readonly RecordedAction[];
  // Phase 1 authoritative extensions (populated by WS-2 scheduler & WS-3 setup)
  readonly viewRevisions?: Readonly<Record<Role, number>>;
  readonly activeTurnRole?: Role;
  readonly frameStack?: readonly ResolutionFrame[];
  readonly activeDecisionWindow?: DecisionWindow | null;
  readonly events?: readonly DomainEvent[];
  readonly revealGrants?: readonly RevealGrant[];
  readonly lastKnownByRole?: Readonly<Record<Role, readonly LastKnownSnapshot[]>>;
  readonly actionDeck?: DeckZonesState;
  readonly rulesFingerprint?: string;
  readonly campaignFingerprint?: string;
}
