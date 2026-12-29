declare module "virtual:starcell-campaign" {
  import type { CampaignPack } from "../core/campaign.js";
  export const BUNDLED_CAMPAIGN_PACK: CampaignPack;
  export const BUNDLED_THEME_TOKENS: Readonly<Record<string, string>> | null;
  export const BUNDLED_ASSET_MAP: Readonly<Record<string, string>>;
  export const IS_PRODUCT_CAMPAIGN: boolean;
}
