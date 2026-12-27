import type { RulesetConfig } from "../../core/config.js";

export type ScannerVsLevel0Mode = "faq_down" | "shift_right_2";
export type PossessionClassificationMode = "faq" | "as_printed";
export type DetectionDeclineMode =
  | "mandatory_when_eligible"
  | "optional_decline_clears_on_departure";
export type SameCardLoyaltyAndRebellionMode =
  | "strictly_subsequent_draw"
  | "same_card_allowed";

export interface ResolvedPolicies {
  readonly officialErrata: boolean;
  readonly officialFaq: boolean;
  readonly scannerVsLevel0Mode: ScannerVsLevel0Mode;
  readonly possessionClassification: PossessionClassificationMode;
  readonly detectionDeclineMode: DetectionDeclineMode;
  readonly sameCardLoyaltyAndRebellion: SameCardLoyaltyAndRebellionMode;
  readonly keepMobileRevealed: boolean;
  readonly rebellionControlIgnoresPdb: boolean;
  readonly possessionCountsVisible: boolean;
}

/**
 * Resolves all Phase 1 configurable policy switches from a RulesetConfig.
 */
export function resolvePolicies(config: RulesetConfig): ResolvedPolicies {
  return Object.freeze({
    officialErrata: config.corrections.officialErrata,
    officialFaq: config.corrections.officialFaq,
    scannerVsLevel0Mode: config.corrections.scannerVsLevel0Mode,
    possessionClassification: config.corrections.possessionClassification,
    detectionDeclineMode: config.corrections.detectionDeclineMode,
    sameCardLoyaltyAndRebellion: config.corrections.sameCardLoyaltyAndRebellion,
    keepMobileRevealed: config.variantFlags.keepMobileRevealed,
    rebellionControlIgnoresPdb: config.variantFlags.rebellionControlIgnoresPdb,
    possessionCountsVisible: config.visibility.possessionCountsVisible,
  });
}

export function getScannerVsLevel0Mode(config: RulesetConfig): ScannerVsLevel0Mode {
  return config.corrections.scannerVsLevel0Mode;
}

export function getPossessionClassification(
  config: RulesetConfig,
): PossessionClassificationMode {
  return config.corrections.possessionClassification;
}

export function isDetectionOptional(config: RulesetConfig): boolean {
  return (
    config.corrections.detectionDeclineMode ===
    "optional_decline_clears_on_departure"
  );
}

export function allowsSameCardRebellion(config: RulesetConfig): boolean {
  return config.corrections.sameCardLoyaltyAndRebellion === "same_card_allowed";
}

export function shouldKeepMobileRevealed(config: RulesetConfig): boolean {
  return config.variantFlags.keepMobileRevealed;
}

export function doesRebellionControlIgnorePdb(config: RulesetConfig): boolean {
  return config.variantFlags.rebellionControlIgnoresPdb;
}
