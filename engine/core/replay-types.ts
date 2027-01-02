import type { RecordedAction } from "./actions.js";
import type { OpaqueSaveBlob } from "./client.js";
import type { Role, ScenarioId, SemVer } from "./ids.js";
import type { RNG_ALGORITHM, RNG_INITIALIZATION_VERSION, SeededRngState } from "./rng.js";
import type { RNG_V2_ALGORITHM, RNG_V2_INITIALIZATION_VERSION } from "./rng-v2.js";

export type { OpaqueSaveBlob };

export type ReplayRngHeader = ReplayRngHeaderV1 | ReplayRngHeaderV2;

export interface ReplayRngHeaderV1 {
  readonly algorithm: typeof RNG_ALGORITHM;
  readonly initializationVersion: typeof RNG_INITIALIZATION_VERSION;
  readonly seed: string;
}

export interface ReplayRngHeaderV2 {
  readonly algorithm: typeof RNG_V2_ALGORITHM;
  readonly initializationVersion: 2 | typeof RNG_V2_INITIALIZATION_VERSION;
  readonly seed: string;
}

export interface ReplayHeader {
  readonly formatVersion: 1;
  readonly stateSchemaVersion: number;
  readonly commandSchemaVersion: number;
  readonly rulesVersion: SemVer;
  readonly rulesFingerprint: string;
  readonly campaignId: string;
  readonly campaignVersion: SemVer;
  readonly campaignFingerprint: string;
  readonly scenarioId: ScenarioId;
  readonly setup: Readonly<Record<string, unknown>>;
  readonly rng: ReplayRngHeader;
}

export interface ReplayRecord {
  readonly header: ReplayHeader;
  readonly actions: readonly RecordedAction[];
  readonly stateHashesByRevision?: Readonly<Record<number, string>>;
}

export interface AgentContinuationState {
  readonly role: Role;
  readonly policyVersion: string;
  readonly memory: Readonly<Record<string, unknown>>;
  readonly agentRng: SeededRngState;
}
