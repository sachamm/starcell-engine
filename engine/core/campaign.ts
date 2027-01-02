import type { RulesetConfig, RulesTier } from "./config.js";
import type {
  ActionDeckSection,
  CombatMode,
  CreatureId,
  EntityId,
  EnvironId,
  EnvironType,
  LoyaltyLevel,
  MissionCode,
  OperativeId,
  PdbLevel,
  PdbStatus,
  PlanetControlState,
  PlanetId,
  PossessionId,
  Role,
  ScenarioId,
  SemVer,
  SpeciesId,
  SystemId,
  TransportId,
  UnitTemplateId,
} from "./ids.js";

export interface CampaignManifestPaths {
  readonly galaxy: string;
  readonly factions: string;
  readonly characters: string;
  readonly missions: string;
  readonly events: string;
  readonly units: string;
  readonly scenarios: string;
  readonly possessions?: string;
  readonly assets?: string;
}

export interface CampaignManifest {
  readonly schemaVersion: SemVer;
  readonly id: string;
  readonly name: string;
  readonly subtitle?: string;
  readonly version: SemVer;
  readonly engineVersion: string;
  readonly license: string;
  readonly description?: string;
  readonly defaultPlayerRole: Role;
  readonly playableRoles: readonly Role[];
  readonly paths: CampaignManifestPaths;
  readonly assetRefs?: {
    readonly titleKeyArt?: string;
    readonly uiAssets?: Readonly<Record<string, string>>;
    readonly steamCapsules?: {
      readonly main?: string;
      readonly header?: string;
      readonly vertical?: string;
      readonly hero?: string;
    };
  };
}

// --- Normative Appendix A: Declarative Condition, Effect & Formula DSL ---

export type TriggerTiming =
  | "passive"
  | "turn_start"
  | "on_declare_mission"
  | "on_mission_success"
  | "on_mission_abort"
  | "on_opponent_mission_success"
  | "on_action_card_drawn"
  | "on_detection_check"
  | "on_search_attempt"
  | "on_character_combat"
  | "on_military_combat"
  | "on_activated_use";

export interface ActivationWindow {
  readonly turn: "actor" | "opponent" | "any";
  readonly phase: "movement" | "search" | "mission";
}

export type ModeDurability =
  | { readonly kind: "permanent"; readonly usesPerPhase?: number }
  | { readonly kind: "single_use"; readonly returnToDeck: boolean; readonly usesPerPhase?: number }
  | {
      readonly kind: "breakdown";
      readonly failOn: readonly number[];
      readonly rollCadence: "per_use" | "per_combat";
      readonly effectStillApplies: true;
      readonly returnToDeck: boolean;
      readonly usesPerPhase?: number;
    };

export type Chooser = "phasing" | "non_phasing" | "owner" | "random";

export type StatKey =
  | "combat"
  | "endurance"
  | "intelligence"
  | "leadership"
  | "diplomacy"
  | "navigation"
  | "hiding"
  | "search"
  | "evasion"
  | "mission_bonus_draws"
  | "military_combat_shift"
  | "character_combat_shift"
  | "wound_reduction";

export type BonusTerm =
  | { readonly kind: "evasion_plus_transport_offense" }
  | { readonly kind: "constant"; readonly value: number }
  | { readonly kind: "max_group_stat"; readonly stat: StatKey; readonly coefficient: number }
  | { readonly kind: "extra_operatives"; readonly coefficient: number }
  | { readonly kind: "actor_relative_loyalty"; readonly coefficient: number }
  | { readonly kind: "environ_coup_rating"; readonly coefficient: 1 | -1 };

export interface BonusDrawFormula {
  readonly terms: readonly BonusTerm[];
}

// Separate until the legacy exhaustive consumers migrate together.
export type ProvinceCondition =
  | Exclude<Condition, { kind: "not" | "all_of" | "any_of" }>
  | { readonly kind: "sovereign_eligible" }
  | { readonly kind: "friendly_prisoner_in_orbit" }
  | { readonly kind: "not"; readonly condition: ProvinceCondition }
  | { readonly kind: "all_of" | "any_of"; readonly conditions: readonly ProvinceCondition[] };

export type Condition =
  | { readonly kind: "actor_role"; readonly role: Role }
  | { readonly kind: "actor_kind"; readonly is: "operative_group" | "camp" }
  | { readonly kind: "planet_control_state"; readonly states: readonly PlanetControlState[] }
  | { readonly kind: "planet_controlled_by"; readonly controller: "actor" | "opponent" | "none" | Role }
  | { readonly kind: "planet_loyalty_in"; readonly levels: readonly LoyaltyLevel[] }
  | { readonly kind: "loyalty_favors"; readonly side: "phasing" | "non_phasing" | Role }
  | { readonly kind: "environ_type_in"; readonly types: readonly EnvironType[] }
  | { readonly kind: "has_coup_rating"; readonly expected: boolean }
  | { readonly kind: "has_coup_marker"; readonly expected: boolean }
  | { readonly kind: "friendly_camp_in_environ"; readonly expected: boolean }
  | { readonly kind: "enemy_present_in_environ"; readonly unitKind: "any" | "military" | "operative" }
  | { readonly kind: "detected_enemy_operative_present"; readonly scope: "environ" | "planet" }
  | { readonly kind: "enemy_leader_with_military"; readonly scope: "environ" }
  | { readonly kind: "base_state"; readonly owner: "actor" | "opponent"; readonly status: PdbStatus; readonly minLevel?: PdbLevel }
  | { readonly kind: "friendly_prisoner_present"; readonly scope: "environ" | "planet" }
  | { readonly kind: "enemy_prisoner_present"; readonly scope: "environ" | "planet" }
  | { readonly kind: "pool_nonempty"; readonly role: "actor" | Role }
  | { readonly kind: "active_operatives_lte_starting_count" }
  | { readonly kind: "possession_deck_nonempty" }
  | { readonly kind: "co_assigned_mission_can_reach_loyalty"; readonly codes: readonly MissionCode[]; readonly level: LoyaltyLevel }
  | { readonly kind: "actor_min_stat"; readonly stat: StatKey; readonly min: number }
  | { readonly kind: "group_any_min_stat"; readonly stat: StatKey; readonly min: number; readonly useEffective: boolean }
  | { readonly kind: "actor_has_tag"; readonly tag: string }
  | { readonly kind: "co_located_with"; readonly operativeId: EntityId }
  | { readonly kind: "mission_code_in"; readonly codes: readonly MissionCode[] }
  | { readonly kind: "all_of"; readonly conditions: readonly Condition[] }
  | { readonly kind: "any_of"; readonly conditions: readonly Condition[] }
  | { readonly kind: "not"; readonly condition: Condition };

export interface RollTableRow {
  readonly from: number;
  readonly to: number;
  readonly effects: readonly Effect[];
}

export interface ChooseOneOption {
  readonly id: string;
  readonly feasibleWhen?: Condition;
  readonly effects: readonly Effect[];
}

export type Effect =
  | { readonly kind: "conditional"; readonly when: Condition; readonly then: readonly Effect[]; readonly else?: readonly Effect[] }
  | { readonly kind: "choose_one"; readonly chooser: Chooser; readonly onNoneFeasible: "skip"; readonly options: readonly ChooseOneOption[] }
  | { readonly kind: "roll_table"; readonly die: "d6"; readonly rows: readonly RollTableRow[] }
  | {
      readonly kind: "shift_loyalty";
      readonly delta: number;
      readonly direction: "toward_actor" | "toward_opponent" | "toward_insurgent" | "toward_hegemony";
      readonly allowTriggerRebellion: boolean;
      readonly placeCoupMarker?: boolean;
    }
  | { readonly kind: "set_loyalty"; readonly level: LoyaltyLevel; readonly allowTriggerRebellion: false }
  | { readonly kind: "start_rebellion" }
  | { readonly kind: "stop_rebellion" }
  | { readonly kind: "set_pdb_status"; readonly owner: "actor" | "opponent"; readonly status: PdbStatus }
  | { readonly kind: "modify_pdb_level"; readonly owner: "actor" | "opponent"; readonly delta: number; readonly effectiveOnly?: boolean }
  | { readonly kind: "establish_camp" }
  | {
      readonly kind: "eliminate_enemy_units";
      readonly maxUnits: number;
      readonly staticMilitiaOnly?: boolean;
      readonly targetScope: "environ" | "planet";
      readonly chooser: Chooser;
    }
  | {
      readonly kind: "subvert_enemy_units";
      readonly chooser: "non_phasing";
      readonly removeOptions: readonly { readonly unitCategory: "militia" | "patrol" | "line"; readonly count: number }[];
      readonly spawnUnitCategory: "insurgent_garrison" | "insurgent_mobile";
      readonly matchEnvironType: true;
      readonly onOverStack: "withhold";
    }
  | { readonly kind: "reveal_enemy_military"; readonly scope: "environ" | "planet"; readonly duration: "turn" }
  | { readonly kind: "record_popular_surge" }
  | {
      readonly kind: "set_mission_phase_flag";
      readonly scope: "environ";
      readonly flag: "block_enemy_search" | "block_creatures" | "block_bonus_draws" | "grant_extra_bonus_draw";
      readonly value: boolean | number;
    }
  | { readonly kind: "modify_bonus_draws"; readonly delta: number; readonly target: "mission_group" }
  | { readonly kind: "set_intel_objective" }
  | { readonly kind: "recruit_operative"; readonly count: number }
  | { readonly kind: "acquire_possession"; readonly count: number }
  | {
      readonly kind: "lose_possession";
      readonly target: "mission_group";
      readonly count: number;
      readonly chooser: Chooser;
      readonly disposal: "return_to_deck" | "destroy";
    }
  | { readonly kind: "claim_transport"; readonly excludeTags: readonly string[] }
  | { readonly kind: "damage_transport"; readonly target: "mission_group_transport"; readonly severity: "damaged" | "destroyed" }
  | { readonly kind: "free_prisoners"; readonly maxCount: number; readonly scope: "environ" }
  | { readonly kind: "kill_operatives"; readonly scope: "designated_target" | "mission_group"; readonly count: number | "all"; readonly chooser: Chooser }
  | { readonly kind: "heal_operatives"; readonly scope: "same_stack"; readonly amount: "all" | number }
  | {
      readonly kind: "wound_operative";
      readonly target: "any_mission_operative_in_environ" | "mission_group" | "active_actor";
      readonly wounds: number;
      readonly chooser: Chooser;
    }
  | { readonly kind: "absorb_wounds"; readonly count: number; readonly thenDiscardSource: boolean }
  | { readonly kind: "capture_mission_group"; readonly requireEnemyPresenceInEnviron: boolean }
  | {
      readonly kind: "disable_enemy_operative";
      readonly targetFilter: { readonly detected: boolean; readonly samePlanet: boolean };
      readonly duration: "phase";
      readonly soleCombatantRule: "victor_choice_capture_or_kill";
    }
  | { readonly kind: "detect_operatives"; readonly scope: "mission_group" | "phasing_in_environ" | "enemy_in_environ" | "enemy_on_planet" }
  | { readonly kind: "trigger_search"; readonly onlyUnsearchedGroup: boolean; readonly allowTwoSearches: boolean }
  | { readonly kind: "found_attack"; readonly attackers: "squad" | "operatives" | "non_phasing_choice" }
  | { readonly kind: "trigger_creature_encounter"; readonly fallbackDroneCount: 0 | 1 | 2; readonly fallbackRequiresOpponentControl: boolean }
  | { readonly kind: "trigger_residents_encounter"; readonly ignoreIfInsurgentOnRebelliousPlanet: boolean }
  | { readonly kind: "abort_mission"; readonly targetMissionCodes: readonly MissionCode[] | "all_in_group" }
  | { readonly kind: "negate_mission"; readonly codes: readonly MissionCode[]; readonly scope: "same_environ" }
  | { readonly kind: "summon_sovereign" }
  | {
      readonly kind: "adjust_resource";
      readonly target: "actor" | "opponent" | "insurgent" | "hegemony";
      readonly currency: "force_points" | "resources";
      readonly delta: number;
    }
  | {
      readonly kind: "open_atrocity_opportunity";
      readonly decider: "actor" | "opponent" | "insurgent" | "hegemony";
      readonly scope?: "planet" | "environ";
    }
  | { readonly kind: "ignore_event"; readonly eventTags: readonly string[]; readonly uses: "first" | "all" }
  | {
      readonly kind: "modify_stat";
      readonly stat: StatKey | "owner_choice";
      readonly delta: number;
      readonly includeBoostableTraits?: boolean;
      readonly requireBasePositive?: boolean;
      readonly combatSide?: "attacker" | "defender" | "any";
      readonly combatModeFilter?: CombatMode | "any";
      readonly searcherKinds?: readonly ("military" | "operative")[];
      readonly missionCodeFilter?: readonly MissionCode[];
      readonly appliesAgainstMultipleSearchers?: boolean;
      readonly appliesTo: "owner" | "owner_force";
      readonly stage?: "before_firefight_multiplier";
      readonly duration: "passive" | "combat_round" | "combat" | "phase" | "until_next_same_segment";
    }
  | {
      readonly kind: "scale_stat";
      readonly target: "hostile_residents_combat";
      readonly numerator: number;
      readonly denominator: number;
      readonly rounding: "down" | "up";
    }
  | {
      readonly kind: "override_rule_flag";
      readonly flag: "ignore_pilot_nav_maneuver_cap" | "immune_to_mental_creatures" | "negate_creature_surprise";
    };

export interface PossessionMode {
  readonly id: string;
  readonly label: string;
  readonly trigger: TriggerTiming;
  readonly activationWindows?: readonly ActivationWindow[];
  readonly when?: Condition;
  readonly durability: ModeDurability;
  readonly effects: readonly Effect[];
}

// --- Campaign Data Definition Contracts (*Def) ---

export interface CreatureGrowthDef {
  readonly fromRound: number;
  readonly everyRounds: number;
  readonly strength: number;
  readonly endurance: number;
}

export interface CreatureDef {
  readonly id: CreatureId;
  readonly name: string;
  readonly description?: string;
  readonly tacticalHint?: string;
  readonly attackStat: "combat" | "intelligence";
  readonly combat: number;
  readonly endurance: number;
  readonly combatMode: CombatMode | "non_combat";
  readonly attackWhen?: Condition;
  readonly attackDicePerRound?: 1 | 2;
  readonly surpriseShift?: number;
  readonly breakOff: "normal" | "not_first_round" | "never";
  readonly breakOffModifier?: number;
  readonly maxRounds?: number;
  readonly fixedColumn?: number;
  readonly defendersCanFightBack?: boolean;
  readonly autoWoundsPerRound?: number;
  readonly woundsReduceStrength?: boolean;
  readonly strengthDeltaPerWound?: number;
  readonly woundsIgnoredForStrength?: number;
  readonly strengthReducedByGroupStat?: StatKey;
  readonly selfWoundColumn?: number;
  readonly growth?: CreatureGrowthDef;
  readonly target?: "operatives" | "transport" | "seize_random_one";
  readonly onEncounter?: readonly Effect[];
  readonly onDefeated?: readonly Effect[];
  readonly onSurvivesRound?: readonly { readonly round: number; readonly effects: readonly Effect[] }[];
  readonly oncePerGame?: boolean;
}

export interface SpeciesProfileDef {
  readonly id: SpeciesId;
  readonly name: string;
  readonly description?: string;
  readonly tacticalHint?: string;
  readonly combat: number;
  readonly endurance: number;
  readonly combatMode: CombatMode;
  readonly environTypes?: readonly EnvironType[];
}

export interface Point2D {
  readonly x: number;
  readonly y: number;
}

export interface ProvinceDef {
  readonly id: EntityId;
  readonly name: string;
  readonly description?: string;
  readonly tacticalHint?: string;
  readonly capitalPlanetId: PlanetId;
  readonly taxScheduleSlot: number;
  readonly adjacentProvinceIds: readonly EntityId[];
  readonly assetRefs?: {
    readonly provinceMap?: string;
  };
}

export interface SpaceRouteDef {
  readonly toSystemId: SystemId;
  readonly jumpDistance: number;
  readonly hazardModifier?: number;
}

export interface StrategicAssignmentDef {
  readonly id: EntityId;
  readonly name?: string;
  readonly provinceIds: readonly EntityId[];
  readonly specialRule?: string;
}

export interface EnvironDef {
  readonly id: EnvironId;
  readonly name: string;
  readonly description?: string;
  readonly tacticalHint?: string;
  readonly environType: EnvironType;
  readonly actionSection: ActionDeckSection;
  readonly size: number;
  readonly resourceStarred?: boolean;
  readonly starFaringPopulationId?: EntityId;
  readonly resourceRating: number;
  readonly coupRating: number | null;
  readonly speciesTags: readonly SpeciesId[];
  readonly creatureId: CreatureId | null;
  readonly hidingCapacity?: number;
  readonly searchModifier?: number;
  readonly combatModifier?: number;
  readonly advancedRecruitmentEligible?: boolean;
  readonly isHqEligible?: boolean;
  readonly localPopulaceProfileId?: EntityId;
}

export interface PlanetDef {
  readonly id: PlanetId;
  readonly name: string;
  readonly description?: string;
  readonly tacticalHint?: string;
  readonly earlyStart: LoyaltyLevel;
  readonly lateStart: LoyaltyLevel;
  readonly lateStartInsurgentControlled?: boolean;
  readonly defaultPdbLevel: PdbLevel;
  readonly orbitBoxId?: EntityId;
  readonly isProvincialCapital?: boolean;
  readonly isCentralGovernmentSeat?: boolean;
  readonly taxValue?: number;
  readonly forcePointValue?: number;
  readonly starFaringPopulations?: readonly EntityId[];
  readonly sovereignId?: EntityId;
  readonly secretEligible?: boolean;
  readonly assetRefs?: {
    readonly mapIcon?: string;
    readonly backdrop?: string;
  };
  readonly environs: readonly EnvironDef[];
}

export interface OffMapEntryRouteDef {
  readonly routeId: EntityId;
  readonly externalSystemId: SystemId;
  readonly entrySystemId: SystemId;
  readonly entryJumpDistance: number;
  readonly entryHazardModifier?: number;
  readonly role?: Role;
}

export interface StarSystemDef {
  readonly id: SystemId;
  readonly name: string;
  readonly description?: string;
  readonly tacticalHint?: string;
  readonly provinceId?: EntityId;
  readonly coordinates?: Point2D;
  readonly offMapEntryRoutes?: readonly OffMapEntryRouteDef[];
  readonly spaceRoutes?: readonly SpaceRouteDef[];
  readonly hqForbidden?: boolean;
  readonly assetRefs?: {
    readonly systemMap?: string;
  };
  readonly planets: readonly PlanetDef[];
}

export interface GalaxyDef {
  readonly systems: readonly StarSystemDef[];
  readonly speciesProfiles: readonly SpeciesProfileDef[];
  readonly creatures: readonly CreatureDef[];
  readonly sentryFallbacks: {
    readonly one: CreatureId;
    readonly two: CreatureId;
  };
  readonly provinces?: readonly ProvinceDef[];
  readonly provincePolygons?: Readonly<Record<EntityId, readonly Point2D[]>>;
  readonly populationHomeworlds?: Readonly<Record<EntityId, readonly PlanetId[]>>;
  readonly strategicAssignments?: readonly StrategicAssignmentDef[];
}

export type AiPersonalityPreset =
  | "iron_garrison"
  | "hunter_killer"
  | "political_technocrat"
  | "shadow_cell"
  | "mass_uprising"
  | "strike_vanguard";

export interface FactionDef {
  readonly role: Role;
  readonly name: string;
  readonly description?: string;
  readonly playstyleSummary?: string;
  readonly pdbRepairParity: "odd" | "even";
  readonly provinceUnitPoolLimits?: Readonly<Record<UnitTemplateId, number>>;
  readonly unitPoolLimits: Readonly<Record<UnitTemplateId, number>>;
  readonly loyaltyLabels?: Readonly<Record<string, string>>;
  readonly rebellionSpawnCostTables?: Readonly<Record<string, unknown>>;
  readonly theme: {
    readonly primaryHex: string;
    readonly accentHex: string;
  };
  readonly resourceCap?: number;
  readonly assetRefs?: {
    readonly crest?: string;
    readonly banner?: string;
    readonly themeTokens?: string;
    readonly titleKeyArt?: string;
  };
  readonly aiPersonalityPresets?: readonly AiPersonalityPreset[];
}

export interface FactionsDef {
  readonly factions: readonly FactionDef[];
}

export interface OperativeTraitDef {
  readonly id: string;
  readonly label: string;
  readonly boostable: boolean;
  readonly trigger: TriggerTiming;
  readonly when?: Condition;
  readonly effects: readonly Effect[];
}

export interface SovereignConfigDef {
  readonly activationThreshold: number;
  readonly alignmentEligibility: readonly Role[];
  readonly localRecruitmentBonus?: number;
  /** @deprecated Movement depends on spaceLeadership. */
  readonly immobile?: boolean;
  readonly provinceId?: EntityId;
  readonly homePlanetId?: PlanetId;
}

export interface SovereignDef {
  readonly id: EntityId;
  readonly name: string;
  readonly title?: string;
  readonly bio?: string;
  readonly tacticalHint?: string;
  readonly provinceId: EntityId;
  readonly homePlanetId: PlanetId;
  readonly homeEnvironId?: EnvironId;
  readonly homePopulationId?: EntityId;
  readonly groundLeadership?: number;
  readonly spaceLeadership?: number;
  readonly combat?: number;
  readonly endurance?: number;
  readonly diplomacy?: number;
  readonly sovereignConfig: SovereignConfigDef;
  readonly assetRefs?: {
    readonly portrait?: string;
    readonly token?: string;
  };
}

export interface CharacterDef {
  readonly id: OperativeId;
  readonly name: string;
  readonly title?: string;
  readonly bio?: string;
  readonly tacticalHint?: string;
  readonly role: Role;
  readonly combat: number;
  readonly endurance: number;
  readonly intelligence: number;
  readonly leadership: number;
  readonly diplomacy: number;
  readonly navigation: number;
  readonly eliteOfficer?: boolean;
  readonly signatureTransportId?: TransportId;
  readonly tags?: readonly string[];
  readonly traits?: readonly OperativeTraitDef[];
  readonly characterClass?: "operative" | "commander" | "sovereign";
  readonly groundLeadership?: number;
  readonly spaceLeadership?: number;
  readonly evasion?: number;
  readonly homePlanetIds?: readonly PlanetId[];
  readonly royalHomePlanetIds?: readonly PlanetId[];
  readonly autoRepairAllStacked?: boolean;
  readonly royalAffiliationIds?: readonly EntityId[];
  readonly startsInReserve?: boolean;
  readonly startingPossessionIds?: readonly PossessionId[];
  readonly sovereignConfig?: SovereignConfigDef;
  readonly assetRefs?: {
    readonly portrait?: string;
    readonly token?: string;
  };
}

export interface UnitTemplateDef {
  readonly id: UnitTemplateId;
  readonly name: string;
  readonly description?: string;
  readonly tacticalHint?: string;
  readonly role: Role;
  readonly category:
    | "militia"
    | "patrol"
    | "line"
    | "insurgent_garrison"
    | "insurgent_mobile"
    | "space"
    | "elite";
  readonly unitClass?: "space" | "ground" | "garrison" | "detachment" | "elite" | "specialist_ambush";
  readonly environCombat: number;
  readonly spaceCombat: number;
  readonly mobile: boolean;
  readonly hiddenStrength: boolean;
  readonly environAffinity?: EnvironType;
  readonly forcePointCost: number;
  readonly availableTiers: readonly RulesTier[];
  readonly recruitmentCategory?: "urban" | "wild" | "space" | "any";
  readonly navigationRating?: number;
  readonly exceptionalNavigationModifier?: number;
  readonly searchRating?: number;
  readonly evasionRating?: number;
  readonly detectionRating?: number;
  readonly resourceCost?: number;
  readonly upkeepCost?: number;
  readonly unpaidUpkeepBehavior?: "replace_or_remove" | "remove";
  readonly replacementUnitId?: UnitTemplateId;
  readonly transportCapacity?: number;
  readonly canInterceptInOrbit?: boolean;
  readonly canRakeFire?: boolean;
  readonly canOrbitalAssault?: boolean;
  readonly ambushOnCharacterSearch?: boolean;
  readonly atrocityCapabilities?: readonly ("devastate_environ" | "destroy_planet")[];
  readonly spaceCapable?: boolean;
  readonly provinceOverrides?: ProvinceUnitOverrides;
  readonly recruitmentSources?: readonly (
    | "hq_only"
    | "resource_track"
    | "force_points"
    | "uprising"
    | "off_map_reinforcement"
  )[];
  readonly assetRefs?: {
    readonly counterIcon?: string;
  };
}

export type ProvinceRecruitmentSource = NonNullable<UnitTemplateDef["recruitmentSources"]>[number]
  | "setup" | "turn_fp" | "local_rebellion" | "sovereign_local";

export type ProvinceUnitTemplateDef = Omit<UnitTemplateDef, "recruitmentSources"> & {
  readonly recruitmentSources?: readonly ProvinceRecruitmentSource[];
};

export type ProvinceUnitOverrides = Partial<Pick<UnitTemplateDef,
  | "unitClass" | "environCombat" | "spaceCombat" | "forcePointCost" | "navigationRating"
  | "hiddenStrength" | "spaceCapable" | "transportCapacity" | "canInterceptInOrbit"
>> & {
  readonly recruitmentSources?: readonly ProvinceRecruitmentSource[];
  readonly purchasableEnvironTypes?: readonly EnvironType[];
};

export interface MissionDef {
  readonly id: EntityId;
  readonly code: MissionCode;
  readonly role: Role;
  readonly name: string;
  readonly description?: string;
  readonly tacticalHint?: string;
  readonly locationScope?: "environ" | "orbit_prisoner" | "orbit_atrocity";
  readonly allowedForCamp: boolean;
  readonly minLetters: number;
  readonly maxLetters: number;
  readonly multiLetterBehavior: "immediate_single" | "bank_or_continue";
  readonly assignPrerequisites: readonly Condition[];
  readonly completionPrerequisites?: readonly Condition[];
  readonly bonusDrawFormula: BonusDrawFormula;
  readonly outcomesByLetterCount: Readonly<Record<string, readonly Effect[]>>;
  readonly onFailureEffects?: readonly Effect[];
  readonly onAbortEffects?: readonly Effect[];
  readonly availableTiers: readonly RulesTier[];
  readonly actionDrawMode?: "environ_size" | "bonus_only" | "alternate_draw" | "direct_check";
  readonly checkAttribute?:
    | "combat"
    | "endurance"
    | "intelligence"
    | "leadership"
    | "groundLeadership"
    | "spaceLeadership"
    | "diplomacy"
    | "navigation"
    | "evasion";
  readonly triggersRebellionOnAbort?: boolean;
  readonly triggersRebellionOnAttempt?: boolean;
  readonly disturbsPrisoner?: boolean;
  readonly repeatableOnPlanet?: boolean;
  readonly assetRefs?: {
    readonly icon?: string;
  };
}

export interface ActionEventDef {
  readonly id: EntityId;
  readonly tags: readonly string[];
  readonly fallbackTags?: readonly string[];
  readonly when?: Condition;
  readonly conflictGroup?: string;
  readonly repeatableForDistinctGroups?: boolean;
  readonly onlyIfMissionCodesActive?: readonly MissionCode[];
  readonly targetScope: "environ" | "planet" | "random_mission_group" | "matching_mission_groups";
  readonly effects: readonly Effect[];
  readonly availableTiers?: readonly RulesTier[];
}

export interface ActionCardSectionDef {
  readonly letters: readonly MissionCode[];
  readonly event: ActionEventDef;
}

export interface ActionCardDef {
  readonly id: EntityId;
  readonly urban: ActionCardSectionDef;
  readonly special: ActionCardSectionDef;
  readonly wild: ActionCardSectionDef;
}

export interface GalacticEventDef {
  readonly id: EntityId;
  readonly name: string;
  readonly targetPhase: string;
  readonly visibility: "public";
  readonly duration: "immediate" | "until_game_turn_end" | "permanent";
  readonly effects: readonly Effect[];
}

export interface PlanetarySecretDef {
  readonly id: EntityId;
  readonly name: string;
  readonly secretType: "trap" | "cache" | "native_ally" | "archive_intel" | "hazard" | "special_site";
  readonly revealTiming: "insurgent_opposing_search_start" | "deliberate" | "intel_reveal" | "global";
  readonly privateToDiscoverer: boolean;
  readonly removableByArchive: boolean;
  readonly oneShot: boolean;
  readonly rebellionResourceExempt: boolean;
  readonly effects: readonly Effect[];
  readonly assetRefs?: {
    readonly icon?: string;
  };
}

export interface PossessionClassification {
  readonly kind: "weapon" | "object" | "companion";
  readonly countsAsPassenger: boolean;
  readonly countsForHidingPenalty: boolean;
  readonly maxPerOperative: number | null;
}

export interface PossessionDef {
  readonly id: PossessionId;
  readonly name: string;
  readonly description?: string;
  readonly tacticalHint?: string;
  readonly classificationByProfile: Readonly<Record<"faq" | "as_printed", PossessionClassification>>;
  readonly modes: readonly PossessionMode[];
  readonly lifecycleMode?: "reusable" | "repairable" | "expended_to_pool" | "permanently_destroyed";
  readonly canBeDamaged?: boolean;
  readonly nonRepairable?: boolean;
  readonly repairCost?: number;
  readonly orbitalSecretDetection?: boolean;
  readonly assetRefs?: {
    readonly icon?: string;
  };
}

export interface TransportDef {
  readonly id: TransportId;
  readonly name: string;
  readonly description?: string;
  readonly tacticalHint?: string;
  readonly role: Role;
  readonly hyperjumpNavBonus?: number;
  readonly maneuver: number;
  readonly passengers: number;
  readonly ignorePilotNavCap?: boolean;
  readonly tags?: readonly string[];
  readonly ownerOperativeId?: OperativeId;
  readonly exclusivePilotId?: OperativeId;
  readonly reusableReplacementPool?: boolean;
  readonly shields?: number;
  readonly offense?: number;
  readonly factionRestricted?: boolean;
  readonly nonRepairable?: boolean;
  readonly genericHegemonyPool?: boolean;
  readonly assetRefs?: {
    readonly icon?: string;
  };
}

export interface PossessionsCatalogDef {
  readonly possessions: readonly PossessionDef[];
  readonly transports: readonly TransportDef[];
}

export type ReinforcementTrigger =
  | { readonly kind: "on_turns"; readonly turns: readonly number[] }
  | { readonly kind: "on_planet_enters_rebellion"; readonly countPerOccurrence: number };

export interface ReinforcementDef {
  readonly id: EntityId;
  readonly role: Role;
  readonly trigger: ReinforcementTrigger;
  readonly unitTemplateId: UnitTemplateId;
  readonly count: number;
  readonly environType?: EnvironType;
  readonly alternateIfPdbRepairedUnitTemplateId?: UnitTemplateId;
}

export type InstantVictoryPredicate =
  | { readonly kind: "all_of"; readonly predicates: readonly InstantVictoryPredicate[] }
  | { readonly kind: "any_of"; readonly predicates: readonly InstantVictoryPredicate[] }
  | { readonly kind: "any_planet_controlled"; readonly role: Role }
  | {
      readonly kind: "specific_planet_plus_others_controlled";
      readonly role: Role;
      readonly planetId: PlanetId;
      readonly otherCount: number;
    }
  | { readonly kind: "all_planets_controlled"; readonly role: Role }
  | { readonly kind: "min_operatives_neutralized"; readonly targetRole: Role; readonly count: number | "all" }
  | { readonly kind: "hq_revealed" }
  | {
      readonly kind: "controlled_planet_count";
      readonly role: Role;
      readonly op: "eq" | "gte" | "lte";
      readonly count: number;
    };

export interface PlanetClassWeightsDef {
  readonly centralSeat: number;
  readonly firstProvinceCapital: number;
  readonly otherCapital: number;
  readonly starFaringHomeworld: number;
  readonly standardPlanet: number;
}

export type ScoringMetric =
  | "planets_in_control_state"
  | "planets_at_loyalty"
  | "controlled_planets_weighted"
  | "political_loyalty_delta"
  | "operatives_eliminated"
  | "operatives_captured"
  | "intel_mission_vp_capped"
  | "named_planet_subset_controlled"
  | "hq_revealed_status"
  | "rebellions_active";

export type SubjectSelector =
  | { readonly kind: "all_planets" }
  | { readonly kind: "named_planet_ids"; readonly planetIds: readonly PlanetId[] }
  | { readonly kind: "all_role_operatives"; readonly role: Role }
  | { readonly kind: "role"; readonly role: Role };

export interface VictoryConditionAstDef {
  readonly instantPredicates: readonly {
    readonly id: EntityId;
    readonly winner: Role;
    readonly evaluationWindow: "immediate" | "end_of_hegemony_player_turn" | "end_of_game_turn";
    readonly condition: InstantVictoryPredicate;
  }[];
  readonly runningTerritorialSchedule?: {
    readonly id: EntityId;
    readonly role: Role;
    readonly evaluationWindow: "end_of_hegemony_player_turn" | "end_of_game_turn";
    readonly threshold: number;
    readonly weights: PlanetClassWeightsDef;
  };
  readonly endOfGameScoring?: {
    readonly id: EntityId;
    readonly turnDeadline: number;
    readonly evaluationWindow: "end_of_game_turn";
    readonly deadlineScoreThreshold?: {
      readonly role: Role;
      readonly minScore: number;
    };
    readonly tieBreaker: Role;
    readonly schedules: readonly {
      readonly scoringRole: Role;
      readonly metric: ScoringMetric;
      readonly subject: SubjectSelector;
      readonly weight: number;
      readonly controlStates?: readonly PlanetControlState[];
      readonly loyalty?: LoyaltyLevel;
      readonly excludeControlStates?: readonly PlanetControlState[];
      readonly planetClassWeights?: PlanetClassWeightsDef;
      readonly cap?: number;
    }[];
  };
  readonly terminalPrecedence: readonly EntityId[];
}

export interface VictoryScheduleDef {
  readonly vpThreshold: number;
  readonly insurgentControlledPlanet: number;
  readonly rebellionPlanet: number;
  readonly unrestNonRebellionPlanet: number;
  readonly patrioticPlanet: number;
  readonly killedEnemyOperative: number;
  readonly killedFriendlyOperative: number;
  readonly capturedEnemyOperative: number;
  readonly capturedFriendlyOperative: number;
  readonly insurgentIntelObjective: number;
  readonly hegemonyIntelObjective: number;
}

export interface ScenarioBriefingDef {
  readonly summary: string;
  readonly insurgentObjective: string;
  readonly hegemonyObjective: string;
  readonly historicalNote?: string;
}

export type SpecialPurchaseTag = "elite" | "specialist_ambush" | "atrocity";
export type SpecialPurchaseCaps = Readonly<Partial<Record<SpecialPurchaseTag, number | null>>>;

export type RecurringFpSchedule =
  | { readonly mode: "controlled_planet_fp_sum"; readonly cap?: number; readonly turn1Zero?: boolean }
  | {
      readonly mode: "scenario_schedule";
      readonly hegemony: {
        readonly turn1: number;
        readonly perTurnAfterTurn1: number;
        readonly overridesByTurn?: Readonly<Record<string, number>>;
      };
      readonly insurgent: {
        readonly turn1: number;
        readonly preBurstPerTurn?: number;
        readonly burstTurn?: {
          readonly turn: number;
          readonly fp: number;
          readonly entryGroupCount: number;
          readonly minFpPerGroup: number;
          readonly requireDistinctRoutes: boolean;
          readonly allowedEntrySystemIds: readonly SystemId[];
        };
        readonly perTurnAfterTurn1?: number;
        readonly perTurnAfterBurst?: number;
        readonly allowedEntrySystemIds: readonly SystemId[];
        readonly overridesByTurn?: Readonly<Record<string, number>>;
      };
    };

export interface ProvinceSetupDef {
  readonly recurringFpSchedule: RecurringFpSchedule;
  readonly insurgentZeroControlledStartPolicy: "off_map_entry_turn1" | "designated_planets" | "reject";
}

export interface ScenarioDef {
  readonly id: ScenarioId;
  readonly name: string;
  readonly description?: string;
  readonly difficultyLabel?: string;
  readonly recommendedTutorial?: boolean;
  readonly estimatedMinutes?: string;
  readonly briefing?: ScenarioBriefingDef;
  readonly setupMode: "early_uprising" | "late_uprising";
  readonly ruleset: RulesetConfig;
  readonly turnLimit: number;
  readonly activeSystemIds: readonly SystemId[];
  readonly planetOverrides?: Readonly<
    Record<
      PlanetId,
      {
        readonly loyalty?: LoyaltyLevel;
        readonly controlState?: PlanetControlState;
        readonly pdbLevel?: PdbLevel;
        readonly pdbStatus?: PdbStatus;
      }
    >
  >;
  readonly reserveOperativeIds?: readonly OperativeId[];
  readonly provinceSetup?: ProvinceSetupDef;
  readonly specialPurchaseCapsByRole?: Readonly<Record<Role, SpecialPurchaseCaps>>;
  readonly startingInsurgentDeploymentPlanetIds?: readonly PlanetId[];
  readonly startingForces: {
    readonly hegemony: {
      readonly units: readonly { readonly unitTemplateId: UnitTemplateId; readonly count: number; readonly environType?: EnvironType }[];
      readonly operativeIds: readonly OperativeId[];
      readonly transportIds: readonly TransportId[];
    };
    readonly insurgent: {
      readonly units: readonly { readonly unitTemplateId: UnitTemplateId; readonly count: number; readonly environType?: EnvironType }[];
      readonly operativeIds: readonly OperativeId[];
      readonly transportIds: readonly TransportId[];
      readonly possessionIds: readonly PossessionId[];
    };
  };
  readonly reinforcements: readonly ReinforcementDef[];
  readonly victorySchedule: VictoryScheduleDef;
  readonly instantVictory: {
    readonly insurgent?: InstantVictoryPredicate;
    readonly hegemony?: InstantVictoryPredicate;
  };
  readonly activeProvinceIds?: readonly EntityId[];
  readonly activeSovereignIds?: readonly EntityId[];
  readonly activeSecretIds?: readonly EntityId[];
  readonly activeStrategicAssignmentIds?: readonly EntityId[];
  readonly startingForcePoints?: {
    readonly hegemony: number;
    readonly insurgent: number;
  };
  readonly startingResources?: {
    readonly hegemony: number;
    readonly insurgent: number;
  };
  readonly expectedTurnBand?: readonly [number, number];
  readonly victoryConditionAst?: VictoryConditionAstDef;
  readonly assetRefs?: {
    readonly scenarioMap?: string;
    readonly briefingArt?: string;
  };
}

export type ExpandedDiceRowDef = Omit<ActionCardDef, "id">;

export interface CampaignPack {
  readonly manifest: CampaignManifest;
  readonly galaxy: GalaxyDef;
  readonly factions: FactionsDef;
  readonly expandedDiceRows?: readonly ExpandedDiceRowDef[];
  readonly substituteTemplates?: readonly CharacterDef[];
  readonly substituteCapsByRole?: Readonly<Record<Role, {
    readonly maxTotalOperatives: number;
    readonly maxConcurrentSubstitutes: number;
  }>>;
  readonly characters: readonly CharacterDef[];
  readonly sovereigns?: readonly SovereignDef[];
  readonly units: readonly UnitTemplateDef[];
  readonly missions: readonly MissionDef[];
  readonly events: readonly ActionCardDef[];
  readonly galacticEvents?: readonly GalacticEventDef[];
  readonly planetarySecrets?: readonly PlanetarySecretDef[];
  readonly strategicAssignments?: readonly StrategicAssignmentDef[];
  readonly possessions: PossessionsCatalogDef;
  readonly scenarios: readonly ScenarioDef[];
}

export type ProvinceInstantVictoryPredicate =
  | Exclude<InstantVictoryPredicate, { kind: "all_of" | "any_of" }>
  | { readonly kind: "all_of" | "any_of"; readonly predicates: readonly ProvinceInstantVictoryPredicate[] }
  | {
      readonly kind: "multi_named_planets_plus_others_controlled";
      readonly role: Role;
      readonly planetIds: readonly PlanetId[];
      readonly otherCount: number;
    }
  | {
      readonly kind: "active_military_unit_count";
      readonly role: Role;
      readonly op: "eq" | "gte" | "lte";
      readonly count: number;
      readonly includeSpecialists?: boolean;
    };
