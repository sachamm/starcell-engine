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
  import type { CampaignPack } from "../core/campaign.js";
  export const BUNDLED_CAMPAIGN_PACK: CampaignPack;
  export const BUNDLED_THEME_TOKENS: Readonly<Record<string, string>> | null;
  export const BUNDLED_ASSET_MAP: Readonly<Record<string, string>>;
  export const IS_PRODUCT_CAMPAIGN: boolean;
}

declare module "virtual:starcell-campaign" {
  import type { CampaignPack } from "../core/campaign.js";
  export const BUNDLED_CAMPAIGN_PACK: CampaignPack;
  export const BUNDLED_THEME_TOKENS: Readonly<Record<string, string>> | null;
  export const BUNDLED_ASSET_MAP: Readonly<Record<string, string>>;
  export const IS_PRODUCT_CAMPAIGN: boolean;
}

type DesktopSlotToken =
  | { readonly kind: "absent" }
  | {
      readonly kind: "slot";
      readonly slotId: string;
      readonly generation: number;
      readonly publicationId: string;
      readonly publicPayloadDigest: string | null;
      readonly publicMetaFingerprint: string;
    }
  | {
      readonly kind: "tombstone";
      readonly slotId: string;
      readonly deletedThroughGen: number;
    }
  | {
      readonly kind: "legacy";
      readonly slotId: string;
      readonly legacyRawSha256: string;
    }
  | {
      readonly kind: "corrupt";
      readonly slotId: string;
      readonly corruptRawSha256: string;
    };

type DesktopSlotReadResult =
  | DesktopSlotToken
  | {
      readonly kind: "read_error";
      readonly slotId: string;
      readonly code: string;
    };

interface DesktopSlotEnvelopeV2 {
  readonly schemaVersion: 2;
  readonly kind: "slot";
  readonly slotId: string;
  readonly generation: number;
  readonly publicationId: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly payload: string;
}

interface DesktopTombstoneEnvelopeV2 {
  readonly schemaVersion: 2;
  readonly kind: "tombstone";
  readonly slotId: string;
  readonly deletedThroughGen: number;
  readonly deletedAtIso: string;
}

interface DesktopSlotMutationOptions {
  readonly expectedLegacyMetaFingerprint?: string;
  readonly backupExistingBeforeOverwrite?: boolean;
  readonly expectedVerifiedPayloadSha256?: string;
}

interface DesktopSlotReadResponse {
  readonly slotId: string;
  readonly token: DesktopSlotReadResult;
  readonly envelope?: DesktopSlotEnvelopeV2 | DesktopTombstoneEnvelopeV2 | null;
  readonly legacyPayload?: string | null;
}

interface DesktopSlotMutationResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly currentToken?: DesktopSlotReadResult;
}

interface StarcellDesktopBridge {
  readonly platform: string;
  isFullscreen(): Promise<boolean>;
  toggleFullscreen(): Promise<boolean>;
  quit(): Promise<void>;
  listSaveSlots(): Promise<readonly string[]>;
  // Typed desktop slot IPCs (W6A/W6B)
  readDesktopSlot?(slotId: string): Promise<DesktopSlotReadResponse>;
  readDesktopSlots?(): Promise<readonly DesktopSlotReadResponse[]>;
  writeDesktopSlot?(
    slotId: string,
    origin: string,
    envelope: DesktopSlotEnvelopeV2,
    expectedToken: DesktopSlotToken,
    options?: DesktopSlotMutationOptions,
  ): Promise<DesktopSlotMutationResult>;
  deleteDesktopSlot?(
    slotId: string,
    deletedThroughGen: number,
    deletedAtIso: string,
    expectedToken: DesktopSlotToken,
    options?: DesktopSlotMutationOptions,
  ): Promise<DesktopSlotMutationResult>;
  // Legacy IPCs kept coexisting during W6A before W6B-1 removes them
  readSaveSlot(slotId: string): Promise<string | null>;
  writeSaveSlot(slotId: string, payload: string): Promise<boolean>;
  deleteSaveSlot(slotId: string): Promise<boolean>;
}

interface Window {
  readonly starcellDesktop?: StarcellDesktopBridge;
}
