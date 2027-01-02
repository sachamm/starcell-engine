/**
 * Serializable RulesetConfig and compiled ResolvedRuleset contracts.
 */

export type RulesTier = "star_system" | "province" | "galactic";

export type VariantProfile = "standard" | "optional_balance" | "extended_overhaul";

export type HqMode = "disabled" | "fixed_baseline" | "relocatable_extension";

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
    readonly clarificationProfile?: "standard" | "strict_baseline";
    readonly enforceSingleOrbitalRescuePerOrbit?: boolean;
    readonly damagedShipCanDescendOrbitToEnviron?: boolean;
    readonly driftAllowsMaintenanceActions?: boolean;
    readonly orbitalLandingBlocking?: boolean;
    readonly orbitalReactionBlockingAndRaking?: boolean;
    readonly pdbSuppressionMode?: "temporary_suppress" | "immediate_down";
    readonly uncontrolledPdbAttackAllowed?: boolean;
    readonly allowDirectDescentFromInterplanetary?: boolean;
    readonly capitalLossLocksPdbPosture?: boolean;
    readonly cargoCapacityPolicy?: "one_non_mobile_per_mobile" | "template_capacity";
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
    readonly persistInspectedMobileVisibility?: boolean;
    readonly alternateControlConversion?: boolean;
    readonly rebellionPropagationEligibility?: boolean;
    readonly restrictEmergencyCrossProvinceMove?: boolean;
    readonly disableExposedHqInstantDefeat?: boolean;
    readonly permanentOperativeEliminationWithCappedSubs?: boolean;
    readonly largeBattleCasualtyScaling?: boolean;
    readonly unitDependentSquadGeneration?: boolean;
    readonly diceBasedMissionResolution?: boolean;
    readonly expandedMissionEventsAndAbortShield?: boolean;
    readonly alternateLandingBlockadeEligibility?: boolean;
    readonly shipOffenseInDefensiveEncounters?: boolean;
    readonly unifiedOrbitalBattlesAndPdbParticipation?: boolean;
    readonly alternateHomeworldPropagation?: boolean;
    readonly expandedSovereignActivationAndPolitics?: boolean;
    readonly revisedSecretsAndEvents?: boolean;
    readonly distributedMilitiaRecruitment?: boolean;
    readonly revisedAtrocityTargetingAndDestruction?: boolean;
    readonly graduatedEndgameWithoutInstantVictory?: boolean;
  };
  readonly capabilities?: Partial<RulesCapabilities>;
  readonly variantProfile?: VariantProfile;
  readonly hqMode?: HqMode;
  readonly hqConcealmentModifier?: number;
  readonly hqRelocationCooldownPlayerTurns?: number;
  readonly hqRelocationInterruptionCooldownPlayerTurns?: number;
  readonly allowStationaryOrbitalInterception?: boolean;
  readonly purchaseDeploymentMode?: "tier_source_specific" | "surface_only";
  readonly tableOverrides?: Partial<RuleTableMap>;
}

export interface ResolvedVariantsSummary {
  readonly profile: VariantProfile;
  readonly tier: RulesTier;
  readonly hqMode: HqMode;
  readonly activeIds: readonly string[];
  readonly supersededIds: readonly string[];
  readonly inapplicableIds: readonly string[];
  readonly flags: Readonly<Record<string, boolean>>;
  readonly suppressions: Readonly<Record<string, boolean>>;
  readonly valid: boolean;
}

export interface ResolvedRuleset {
  readonly config: RulesetConfig;
  readonly capabilities: RulesCapabilities;
  readonly hqMode?: HqMode;
  readonly variants?: ResolvedVariantsSummary;
  readonly fingerprint: string;
}

export interface CompiledRuleset extends ResolvedRuleset {
  readonly hqMode: HqMode;
  readonly variants: ResolvedVariantsSummary;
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
