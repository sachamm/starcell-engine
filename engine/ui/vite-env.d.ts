declare module "*?worker&inline" {
  const WorkerCtor: {
    new (options?: { name?: string }): Worker;
  };
  export default WorkerCtor;
}

declare module "virtual:starcell-campaign-public" {
  import type { CampaignManifest, FactionsDef } from "../core/campaign.js";
  import type { PublicScenarioSummary } from "../core/catalog.js";
  export interface PublicCampaignPack {
    readonly manifest: CampaignManifest;
    readonly factions: FactionsDef;
    readonly scenarios: readonly PublicScenarioSummary[];
  }
  export const BUNDLED_PUBLIC_CAMPAIGN_PACK: PublicCampaignPack;
  export const BUNDLED_THEME_TOKENS: Readonly<Record<string, string>> | null;
  export const BUNDLED_ASSET_MAP: Readonly<Record<string, string>>;
  export const IS_PRODUCT_CAMPAIGN: boolean;
}

declare module "virtual:starcell-campaign-host" {
  type CampaignPack = import("../core/campaign.js").CampaignPack;
  export const BUNDLED_CAMPAIGN_PACK: CampaignPack;
  export const BUNDLED_THEME_TOKENS: Readonly<Record<string, string>> | null;
  export const BUNDLED_ASSET_MAP: Readonly<Record<string, string>>;
  export const IS_PRODUCT_CAMPAIGN: boolean;
}

declare module "virtual:starcell-campaign" {
  type CampaignPack = import("../core/campaign.js").CampaignPack;
  export const BUNDLED_CAMPAIGN_PACK: CampaignPack;
  export const BUNDLED_THEME_TOKENS: Readonly<Record<string, string>> | null;
  export const BUNDLED_ASSET_MAP: Readonly<Record<string, string>>;
  export const IS_PRODUCT_CAMPAIGN: boolean;
}

type DesktopSlotToken = import("./view-model/save-slots.js").DesktopSlotToken;
type DesktopReadResult =
  DesktopSlotToken | { readonly kind: "read_error"; readonly slotId: string; readonly code: string };
type DesktopSlotReadResult = DesktopReadResult;
interface DesktopSlotEnvelope {
  readonly schemaVersion: 2;
  readonly kind: "slot";
  readonly slotId: string;
  readonly generation: number;
  readonly publicationId: string;
  readonly metadata: import("./view-model/save-slots.js").SaveSlotMetadata;
  readonly payload: string;
}
interface DesktopTombstoneEnvelope {
  readonly schemaVersion: 2;
  readonly kind: "tombstone";
  readonly slotId: string;
  readonly deletedThroughGen: number;
  readonly deletedAtIso: string;
}
type DesktopSlotEnvelopeV2 = DesktopSlotEnvelope;
type DesktopTombstoneEnvelopeV2 = DesktopTombstoneEnvelope;
interface DesktopSlotMutationOptions {
  readonly expectedLegacyMetaFingerprint?: string;
  readonly backupExistingBeforeOverwrite?: boolean;
  readonly expectedVerifiedPayloadSha256?: string;
}
interface DesktopSlotReadResponse {
  readonly token: DesktopReadResult;
  readonly metadata: import("./view-model/save-slots.js").LegacySlotMetadata | null;
  readonly payload: string | null;
  readonly tombstone: Omit<DesktopTombstoneEnvelope, "schemaVersion" | "kind"> | null;
}
interface DesktopSlotMutationResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly token?: DesktopSlotToken;
  readonly currentSlot?: DesktopSlotReadResponse;
  readonly semanticRecheckRequired?: boolean;
}
interface StarcellDesktopBridge {
  readonly platform: string;
  isFullscreen(): Promise<boolean>;
  toggleFullscreen(): Promise<boolean>;
  quit(): Promise<void>;
  listSaveSlots(): Promise<readonly string[]>;
  readDesktopSlot(slotId: string): Promise<DesktopSlotReadResponse>;
  readDesktopSlots(): Promise<Readonly<Record<string, DesktopSlotReadResponse>>>;
  writeDesktopSlot(
    slotId: string,
    origin: "manual" | "autosave",
    envelope: DesktopSlotEnvelopeV2,
    expectedToken: DesktopSlotToken,
    options?: DesktopSlotMutationOptions,
  ): Promise<DesktopSlotMutationResult>;
  deleteDesktopSlot(
    slotId: string,
    deletedThroughGen: number,
    deletedAtIso: string,
    expectedToken: DesktopSlotToken,
    options?: DesktopSlotMutationOptions,
  ): Promise<DesktopSlotMutationResult>;
}

interface Window {
  readonly starcellDesktop?: StarcellDesktopBridge;
}
