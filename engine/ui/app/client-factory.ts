import type {
  DecisionKind,
  Role,
  SeatClient,
  SessionStorageClient,
} from "../../core/client.js";

/**
 * Clean Wave 3 integration seam for swapping FixtureSeatClient -> live LocalGameHost + AI.
 * Strictly bound to a single SeatClient<R> for solo and remote play.
 */

export type DemoPresetId =
  | "u1_orbital"
  | "u2_movement_privacy"
  | "u3_search_combat_items"
  | "u4_rebellion_missions"
  | "u5_full_loop";

export interface SeatSession<R extends Role = Role> {
  readonly client: SeatClient<R>;
  readonly storage: SessionStorageClient | null;
  readonly modeLabel: string;
  readonly dispose?: () => void;
}

export interface SeatClientFactoryOptions {
  readonly role: Role;
  readonly scenarioId: string;
  readonly presetId: DemoPresetId;
  readonly fixtureKind?: DecisionKind;
}

export type SeatClientFactory = (options: SeatClientFactoryOptions) => SeatSession<Role>;
