declare module "virtual:starcell-campaign" {
  import type { CampaignPack } from "../core/campaign.js";
  export const BUNDLED_CAMPAIGN_PACK: CampaignPack;
  export const BUNDLED_THEME_TOKENS: Readonly<Record<string, string>> | null;
  export const BUNDLED_ASSET_MAP: Readonly<Record<string, string>>;
  export const IS_PRODUCT_CAMPAIGN: boolean;
}

interface StarcellDesktopBridge {
  readonly platform: string;
  isFullscreen(): Promise<boolean>;
  toggleFullscreen(): Promise<boolean>;
  quit(): Promise<void>;
  listSaveSlots(): Promise<readonly string[]>;
  readSaveSlot(slotId: string): Promise<string | null>;
  writeSaveSlot(slotId: string, payload: string): Promise<boolean>;
  deleteSaveSlot(slotId: string): Promise<boolean>;
}

interface Window {
  readonly starcellDesktop?: StarcellDesktopBridge;
}
