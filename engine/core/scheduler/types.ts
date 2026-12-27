import type { GameAction } from "../actions.js";
import type { EngineFaultCode, GameOutcome } from "../frames.js";
import type { Role } from "../ids.js";
import type { GameState } from "../state.js";

/**
 * Canonical role delivery order for simultaneous DecisionWindow barriers.
 */
export const CANONICAL_ROLE_ORDER: readonly [Role, Role] = ["insurgent", "hegemony"] as const;

export interface BarrierCommitments {
  readonly barrierId: string;
  readonly actions: Partial<Record<Role, GameAction>>;
}

export interface TransactionUndoFlags {
  readonly cardAccessed: boolean;
  readonly hiddenInspected: boolean;
  readonly irreversibleEffect: boolean;
}

export type SchedulerRunResult =
  | {
      readonly ok: true;
      readonly state: GameState;
      readonly outcome: GameOutcome | null;
      readonly stepsExecuted: number;
      readonly undoFlags: TransactionUndoFlags;
    }
  | {
      readonly ok: false;
      readonly faultCode: EngineFaultCode;
      readonly message: string;
    };
