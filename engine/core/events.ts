import type { EntityId, EnvironId, EventId, GrantId, Role } from "./ids.js";

export type RevealGrantExpiry =
  | { readonly kind: "end_of_hyperjump"; readonly transitId: EntityId }
  | { readonly kind: "end_of_combat"; readonly combatId: EntityId }
  | { readonly kind: "end_of_search"; readonly searchId: EntityId }
  | { readonly kind: "end_of_turn"; readonly turn: number }
  | { readonly kind: "permanent" };

export interface RevealGrant {
  readonly id: GrantId;
  readonly targetEntityId: EntityId;
  readonly viewerRole: Role;
  readonly expiry: RevealGrantExpiry;
}

export interface LastKnownSnapshot {
  readonly entityId: EntityId;
  readonly observedTurn: number;
  readonly observedSeq: number;
  readonly observedEnviron: EnvironId | null;
  readonly disclosedFacts: Readonly<Record<string, unknown>>;
}

export interface DomainEvent {
  readonly id: EventId;
  readonly seq: number;
  readonly turn: number;
  readonly phase: string;
  readonly kind: string;
  readonly actorRole: Role | null;
  readonly visibility: "public" | Role;
  readonly payload: Readonly<Record<string, unknown>>;
}

/**
 * Role-materialized event log entry safe to expose over SeatClient<R>.
 * Never exposes hidden sibling events or internal host frame IDs.
 */
export interface EventLogEntry {
  readonly seq: number;
  readonly turn: number;
  readonly phase: string;
  readonly kind: string;
  readonly actorRole: Role | null;
  readonly causalParentSeq: number | null;
  readonly summary: string;
  readonly data: Readonly<Record<string, unknown>>;
}
