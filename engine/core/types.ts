/**
 * Compatibility barrel preserving Phase 0 public type exports.
 * New code should import from the narrower contract modules (`./ids.js`, `./client.js`,
 * `./campaign.js`, `./decisions.js`, `./frames.js`, `./state.js`, etc.).
 */

export type { Role } from "./ids.js";
export type { SeededRngState } from "./rng.js";
export type { CampaignManifest, CampaignManifestPaths } from "./campaign.js";
export type { PendingDecision } from "./decisions.js";
export type {
  ActionEnvelope,
  ActionErrorCode,
  ActionPayload,
  RecordedAction,
} from "./actions.js";
export type { GameState, SecretBaseState } from "./state.js";
export type { ObservedState } from "./projection/types.js";
export type { GameHost, SubmitActionResult } from "./kernel.js";
