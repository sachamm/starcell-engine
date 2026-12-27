/**
 * Serializable RulesetConfig and compiled ResolvedRuleset contracts.
 */

export type RulesTier = "star_system" | "province" | "galactic";

export interface RulesCapabilities {
  readonly spaceMovement: boolean;
  readonly spaceCombat: boolean;
  readonly forcePointEconomy: boolean;
  readonly secretBaseRelocation: boolean;
  readonly provincialEvents: boolean;
  readonly galacticAtrocity: boolean;
}

export type RuleTableMap = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

export interface RulesetConfig {
  readonly schemaVersion: 1;
  readonly tier: RulesTier;
  readonly baseline: "official_2e";
  readonly corrections: {
    readonly officialErrata: boolean;
    readonly officialFaq: boolean;
    readonly scannerVsLevel0Mode: "faq_down" | "shift_right_2";
    readonly possessionClassification: "faq" | "as_printed";
    readonly detectionDeclineMode:
      | "mandatory_when_eligible"
      | "optional_decline_clears_on_departure";
    readonly sameCardLoyaltyAndRebellion:
      | "strictly_subsequent_draw"
      | "same_card_allowed";
  };
  readonly visibility: {
    readonly undetectedOperativeVisibility:
      | "public_untargetable"
      | "hidden_from_opponent";
    readonly possessionCountsVisible: boolean;
    readonly missionAssignmentsVisible: boolean;
  };
  readonly variantFlags: {
    readonly keepMobileRevealed: boolean;
    readonly rebellionControlIgnoresPdb: boolean;
    readonly actionResolutionMode: "card_deck" | "dice_table";
  };
  readonly capabilities?: Partial<RulesCapabilities>;
  readonly tableOverrides?: Partial<RuleTableMap>;
}

export interface ResolvedRuleset {
  readonly config: RulesetConfig;
  readonly capabilities: RulesCapabilities;
  readonly fingerprint: string;
}

export const DEFAULT_STAR_SYSTEM_RULESET_CONFIG: RulesetConfig = {
  schemaVersion: 1,
  tier: "star_system",
  baseline: "official_2e",
  corrections: {
    officialErrata: true,
    officialFaq: true,
    scannerVsLevel0Mode: "faq_down",
    possessionClassification: "faq",
    detectionDeclineMode: "mandatory_when_eligible",
    sameCardLoyaltyAndRebellion: "strictly_subsequent_draw",
  },
  visibility: {
    undetectedOperativeVisibility: "public_untargetable",
    possessionCountsVisible: false,
    missionAssignmentsVisible: true,
  },
  variantFlags: {
    keepMobileRevealed: false,
    rebellionControlIgnoresPdb: false,
    actionResolutionMode: "card_deck",
  },
};
