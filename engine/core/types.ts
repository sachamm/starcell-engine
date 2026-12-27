export type Role = "insurgent" | "hegemony";

export interface SeededRngState {
  readonly seed: number;
  readonly state: number;
  readonly draws: number;
}

export interface CampaignManifestPaths {
  readonly galaxy: string;
  readonly factions: string;
  readonly characters: string;
  readonly missions: string;
  readonly events: string;
  readonly units: string;
  readonly scenarios: string;
  readonly assets?: string;
}

export interface CampaignManifest {
  readonly schemaVersion: string;
  readonly id: string;
  readonly name: string;
  readonly subtitle?: string;
  readonly version: string;
  readonly engineVersion: string;
  readonly license: string;
  readonly description?: string;
  readonly defaultPlayerRole: Role;
  readonly playableRoles: readonly Role[];
  readonly paths: CampaignManifestPaths;
}

export interface PendingDecision {
  readonly role: Role;
  readonly kind: string;
  readonly promptId: string;
}

export interface ActionPayload {
  readonly type: string;
  readonly promptId?: string;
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
}

export interface SecretBaseState {
  readonly locationId: string | null;
  readonly revealed: boolean;
}

/**
 * Authoritative host-only state.
 * Must never be passed directly to UI or PlayerAgent implementations.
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
}

/**
 * Role-filtered projection safe to send to a human UI or AI PlayerAgent.
 * Never includes host RNG internals or unrevealed opponent secrets.
 */
export interface ObservedState {
  readonly viewerRole: Role;
  readonly campaignId: string;
  readonly scenarioId: string;
  readonly revision: number;
  readonly turn: number;
  readonly phase: string;
  readonly pendingDecisions: readonly PendingDecision[];
  readonly knownSecretBaseLocationId: string | null;
  readonly secretBaseRevealed: boolean;
  readonly actionCount: number;
}

export type SubmitActionResult =
  | { readonly ok: true; readonly revision: number; readonly observed: ObservedState }
  | { readonly ok: false; readonly code: ActionErrorCode; readonly message: string };

export type ActionErrorCode =
  | "STALE_REVISION"
  | "UNEXPECTED_ROLE"
  | "UNEXPECTED_PROMPT"
  | "INVALID_ACTION";

/**
 * Transport-agnostic game host boundary.
 * Solo mode uses LocalGameHost; live and async PvP swap in a remote implementation.
 */
export interface GameHost {
  getObservedState(role: Role): ObservedState;
  submitAction(envelope: ActionEnvelope): SubmitActionResult;
}
