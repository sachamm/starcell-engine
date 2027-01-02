import type { PlayerSession } from "../../core/session.js";
import type { AiWorkerPort } from "../view-model/solo-controller.js";
import type {
  DecisionKind,
  ObservedState,
  PublicCatalog,
  Role,
  SeatClient,
  SessionStorageClient,
  VisiblePrompt,
} from "../../core/client.js";
import type { RulesetConfig } from "../../core/config.js";
import type { LegalActionSet } from "../../rules/legal/types.js";
import type { ReferenceTableSection, RulesQuerySet } from "../../rules/queries/index.js";

/**
 * Clean integration seam for swapping FixtureSeatClient <-> live LocalGameHost + AI.
 * Strictly bound to a single SeatClient<R> for solo and remote play (zero hotseat).
 */

export type SessionMode = "live" | "fixtures";

export type DemoPresetId =
  "u1_orbital" | "u2_movement_privacy" | "u3_search_combat_items" | "u4_rebellion_missions" | "u5_full_loop";

export type UiAiDifficulty = "novice" | "standard" | "veteran" | "expert";

export type UiAiPersonality =
  | "balanced"
  | "iron_garrison"
  | "hunter_killer"
  | "political_technocrat"
  | "shadow_cell"
  | "mass_uprising"
  | "strike_vanguard";

export interface UiVariantMeta {
  readonly id: string;
  readonly flag: string;
  readonly applicableTiers: readonly ("star_system" | "province" | "galactic")[];
  readonly profiles: readonly ("optional_balance" | "extended_overhaul")[];
  readonly dependencies: readonly string[];
  readonly conflicts: readonly string[];
  readonly supersededBy: readonly string[];
  readonly summary: string;
}

export interface StarSystemRulesetOverrides {
  readonly keepMobileRevealed?: boolean;
  readonly rebellionControlIgnoresPdb?: boolean;
  readonly scannerVsLevel0Mode?: RulesetConfig["corrections"]["scannerVsLevel0Mode"];
  readonly possessionClassification?: RulesetConfig["corrections"]["possessionClassification"];
  readonly detectionDeclineMode?: RulesetConfig["corrections"]["detectionDeclineMode"];
  readonly sameCardLoyaltyAndRebellion?: RulesetConfig["corrections"]["sameCardLoyaltyAndRebellion"];
  readonly possessionCountsVisible?: boolean;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export type LocalPersistenceResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code:
        | "QUOTA_EXCEEDED"
        | "STORAGE_UNAVAILABLE"
        | "NOT_FOUND"
        | "CORRUPT"
        | "INCOMPATIBLE_RULESET_VERSION"
        | "CAMPAIGN_VERSION_MISMATCH"
        | "CAMPAIGN_FINGERPRINT_MISMATCH"
        | "IMPORT_FAILED";
      readonly message: string;
      readonly offerExport: boolean;
    };

/**
 * Trusted local-only persistence wrapper that keeps OpaqueSaveBlob, checksums,
 * and Solo AI continuation envelopes strictly out of UI view/ARIA/status text.
 */
export interface LocalPersistenceClient {
  captureSlotSnapshot?: NonNullable<
    import("../view-model/solo-controller.js").SoloLocalPersistenceClient["captureSlotSnapshot"]
  >;
  saveToLocalSlot(slotKey: string, storage?: StorageLike): Promise<LocalPersistenceResult>;
  loadFromLocalSlot(slotKey: string, storage?: StorageLike): Promise<LocalPersistenceResult>;
  exportOpaqueDownloadPayload(): Promise<
    { readonly ok: true; readonly payload: string } | { readonly ok: false; readonly message: string }
  >;
  importOpaqueDownloadPayload(raw: string): Promise<LocalPersistenceResult>;
}

export interface AiTurnStatus {
  readonly state: "idle" | "running" | "failed";
  readonly message: string | null;
  readonly failures: number;
}

export interface SeatSession<R extends Role = Role> {
  readonly client: SeatClient<R>;
  readonly playerSession?: PlayerSession<R>;
  readonly cancelQueuedSaves?: () => void;
  readonly storage: SessionStorageClient | null;
  readonly localPersistence?: LocalPersistenceClient | null;
  readonly mode: SessionMode;
  readonly modeLabel: string;
  readonly aiDifficulty?: UiAiDifficulty;
  readonly aiPersonality?: UiAiPersonality;
  readonly legalFor?: (view: ObservedState, prompt: VisiblePrompt, catalog: PublicCatalog) => LegalActionSet;
  readonly queries?: RulesQuerySet;
  readonly concede?: () => Promise<boolean>;
  readonly onAiStatusChange?: (listener: (status: AiTurnStatus) => void) => () => void;
  readonly retryAiTurn?: () => void;
  readonly dispose?: () => void;
}

export interface SeatClientFactoryOptions {
  readonly workerPort?: AiWorkerPort;
  readonly reservedFallbackBudgetMs?: number;
  readonly mode: SessionMode;
  readonly role: Role;
  readonly scenarioId: string;
  readonly seed: string;
  readonly presetId: DemoPresetId;
  readonly fixtureKind?: DecisionKind;
  readonly aiDifficulty?: UiAiDifficulty;
  readonly aiPersonality?: UiAiPersonality;
  readonly rulesetOverrides?: StarSystemRulesetOverrides;
}

export type SeatClientFactory = (options: SeatClientFactoryOptions) => SeatSession<Role>;

export interface AppStaticMetadata {
  readonly variantCatalog?: readonly UiVariantMeta[];
  readonly referenceTablesByTier?: Partial<Record<RulesetConfig["tier"], readonly ReferenceTableSection[]>>;
  readonly referenceTables?: readonly ReferenceTableSection[];
}

export function checkRulesetCompatibility(overrides?: StarSystemRulesetOverrides): LocalPersistenceResult {
  return overrides?.rebellionControlIgnoresPdb === true
    ? {
        ok: false,
        code: "INCOMPATIBLE_RULESET_VERSION",
        message: "This save uses an older control rule. Export it to keep a copy.",
        offerExport: true,
      }
    : { ok: true };
}
