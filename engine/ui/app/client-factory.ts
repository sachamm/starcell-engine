import type {
  DecisionKind,
  ObservedState,
  PublicCatalog,
  Role,
  SeatClient,
  SessionStorageClient,
  VisiblePrompt,
} from "../../core/client.js";
import type { LegalActionSet } from "../../rules/legal/types.js";
import type { RulesQuerySet } from "../../rules/queries/types.js";

/**
 * Clean Wave 3 integration seam for swapping FixtureSeatClient <-> live LocalGameHost + AI.
 * Strictly bound to a single SeatClient<R> for solo and remote play (zero hotseat).
 */

export type SessionMode = "live" | "fixtures";

export type DemoPresetId =
  | "u1_orbital"
  | "u2_movement_privacy"
  | "u3_search_combat_items"
  | "u4_rebellion_missions"
  | "u5_full_loop";

export interface SeatSession<R extends Role = Role> {
  readonly client: SeatClient<R>;
  readonly storage: SessionStorageClient | null;
  readonly mode: SessionMode;
  readonly modeLabel: string;
  readonly legalFor?: (
    view: ObservedState,
    prompt: VisiblePrompt,
    catalog: PublicCatalog,
  ) => LegalActionSet;
  readonly queries?: RulesQuerySet;
  readonly dispose?: () => void;
}

export interface SeatClientFactoryOptions {
  readonly mode: SessionMode;
  readonly role: Role;
  readonly scenarioId: string;
  readonly seed: string;
  readonly presetId: DemoPresetId;
  readonly fixtureKind?: DecisionKind;
}

export type SeatClientFactory = (options: SeatClientFactoryOptions) => SeatSession<Role>;
