/**
 * Note: `campaign-bundle.ts` is imported inside `engine/ui/app/**` (strictly browser-safe).
 */
import type { CampaignPack } from "../../core/campaign.js";
import type { PublicScenarioSummary } from "../../core/catalog.js";
import {
  BUNDLED_ASSET_MAP,
  BUNDLED_PUBLIC_CAMPAIGN_PACK,
  BUNDLED_THEME_TOKENS,
  IS_PRODUCT_CAMPAIGN,
  type PublicCampaignPack,
} from "virtual:starcell-campaign-public";
import { BUNDLED_CAMPAIGN_PACK } from "virtual:starcell-campaign";

/**
 * Browser-safe campaign pack accessors sourced from `virtual:starcell-campaign-public`
 * (and legacy `virtual:starcell-campaign` compatibility export until W6B/W6C migrate all callers).
 * Zero `node:*` imports: Vite validates and bundles the target campaign pack
 * (`STARCELL_CAMPAIGN_DIR`, defaulting to `examples/minimal-sandbox`) at build/dev time.
 */

export type { PublicCampaignPack };

export interface BundledScenarioOption {
  readonly id: string;
  readonly label: string;
}

export const BUNDLED_CAMPAIGN_ASSET_MAP: Readonly<Record<string, string>> = BUNDLED_ASSET_MAP;
export const BUNDLED_CAMPAIGN_THEME_TOKENS: Readonly<Record<string, string>> | null =
  BUNDLED_THEME_TOKENS;
export const BUNDLED_IS_PRODUCT_CAMPAIGN: boolean = IS_PRODUCT_CAMPAIGN;
export const BUNDLED_PUBLIC_CAMPAIGN: PublicCampaignPack = BUNDLED_PUBLIC_CAMPAIGN_PACK;

export const BUNDLED_SCENARIO_SUMMARIES: readonly PublicScenarioSummary[] =
  BUNDLED_PUBLIC_CAMPAIGN_PACK.scenarios;

export const BUNDLED_SCENARIO_OPTIONS: readonly BundledScenarioOption[] = BUNDLED_SCENARIO_SUMMARIES
  .filter((s) => s.playable)
  .map((s) => ({
    id: s.id,
    label: IS_PRODUCT_CAMPAIGN ? s.name : `${s.name} (${s.id})`,
  }));

export function loadBundledPublicCampaignPack(): PublicCampaignPack {
  return BUNDLED_PUBLIC_CAMPAIGN_PACK;
}

export function loadBundledCampaignPack(): CampaignPack {
  return BUNDLED_CAMPAIGN_PACK;
}

/**
 * Backwards-compatible alias kept for existing tests and composition roots.
 */
export function loadBundledMinimalSandboxCampaign(): CampaignPack {
  return BUNDLED_CAMPAIGN_PACK;
}
