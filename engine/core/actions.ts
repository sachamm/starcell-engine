import type { DecisionKind } from "./decisions.js";
import type { PromptId, Role } from "./ids.js";

export type ActionErrorCode =
  | "STALE_REVISION"
  | "UNEXPECTED_ROLE"
  | "UNEXPECTED_PROMPT"
  | "INVALID_ACTION"
  | "ENGINE_FAULT";

export interface GameAction {
  readonly kind: DecisionKind;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface ActionPayload {
  readonly type: string;
  readonly promptId?: PromptId;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface ActionEnvelope {
  readonly expectedRevision: number;
  readonly role: Role;
  readonly action: ActionPayload;
}

export interface RecordedAction {
  readonly revision: number;
  readonly turn: number;
  readonly phase: string;
  readonly role: Role;
  readonly action: ActionPayload;
  readonly promptId?: PromptId;
  readonly gameAction?: GameAction;
}
