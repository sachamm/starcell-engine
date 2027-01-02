import type {
  ActionCardDef,
  CampaignManifest,
  CharacterDef,
  CreatureDef,
  ExpandedDiceRowDef,
  FactionDef,
  MissionDef,
  OffMapEntryRouteDef,
  PossessionDef,
  ProvinceDef,
  ProvinceSetupDef,
  ReinforcementDef,
  ScenarioBriefingDef,
  ScenarioDef,
  SovereignDef,
  SpecialPurchaseCaps,
  SpeciesProfileDef,
  StarSystemDef,
  TransportDef,
  UnitTemplateDef,
  VictoryScheduleDef,
} from "./campaign.js";
import type { HqMode, RulesetConfig, RulesTier } from "./config.js";
import type {
  EntityId,
  EnvironType,
  PlanetId,
  Role,
  ScenarioId,
  SystemId,
  UnitTemplateId,
} from "./ids.js";

/**
 * Strictly public scenario metadata safe for Scenario Setup & Roadmap UI.
 * Excludes startingForces, reserveOperativeIds, secret placements, and deck order.
 */
export interface PublicScenarioSummary {
  readonly id: ScenarioId;
  readonly name: string;
  readonly tier: RulesTier;
  readonly hqMode: HqMode;
  readonly setupMode: ScenarioDef["setupMode"];
  readonly turnLimit: number;
  readonly description?: string;
  readonly difficultyLabel?: string;
  readonly recommendedTutorial?: boolean;
  readonly estimatedMinutes?: string;
  readonly briefing?: ScenarioBriefingDef;
  readonly assetRefs?: ScenarioDef["assetRefs"];
  readonly activeSystemCount: number;
  readonly activeProvinceCount: number;
  readonly playable: boolean;
}

export function publicScenarioSummary(scenario: ScenarioDef): PublicScenarioSummary {
  return {
    id: scenario.id,
    name: scenario.name,
    tier: scenario.ruleset.tier,
    hqMode: scenario.ruleset.hqMode ?? (scenario.ruleset.tier === "galactic" ? "fixed_baseline" : "disabled"),
    setupMode: scenario.setupMode,
    turnLimit: scenario.turnLimit,
    ...(scenario.description !== undefined ? { description: scenario.description } : {}),
    ...(scenario.difficultyLabel !== undefined ? { difficultyLabel: scenario.difficultyLabel } : {}),
    ...(scenario.recommendedTutorial !== undefined ? { recommendedTutorial: scenario.recommendedTutorial } : {}),
    ...(scenario.estimatedMinutes !== undefined ? { estimatedMinutes: scenario.estimatedMinutes } : {}),
    ...(scenario.briefing !== undefined ? { briefing: { ...scenario.briefing } } : {}),
    ...(scenario.assetRefs !== undefined ? { assetRefs: { ...scenario.assetRefs } } : {}),
    activeSystemCount: scenario.activeSystemIds.length,
    activeProvinceCount: scenario.activeProvinceIds?.length ?? 0,
    playable: scenario.ruleset.tier === "star_system" || scenario.ruleset.tier === "province",
  };
}

export type PublicProvinceSummary = Pick<
  ProvinceDef,
  "id" | "name" | "capitalPlanetId" | "taxScheduleSlot" | "adjacentProvinceIds"
>;

export function publicProvinceSummary({
  id, name, capitalPlanetId, taxScheduleSlot, adjacentProvinceIds,
}: ProvinceDef): PublicProvinceSummary {
  return { id, name, capitalPlanetId, taxScheduleSlot, adjacentProvinceIds: [...adjacentProvinceIds] };
}

export interface PublicEntrySystemSummary {
  readonly systemId: SystemId;
  readonly routes: readonly OffMapEntryRouteDef[];
}

export interface PublicProvinceSetup {
  readonly recurringFpSchedule: ProvinceSetupDef["recurringFpSchedule"];
  readonly insurgentZeroControlledStartPolicy: ProvinceSetupDef["insurgentZeroControlledStartPolicy"];
  readonly insurgentStartsOffMap: boolean;
  readonly startingInsurgentDeploymentPlanetIds?: readonly PlanetId[];
}

/**
 * Public campaign catalog safe to share with SeatClient<R>, UI, and AI.
 * Strictly excludes undisclosed scenario placements, private deck order,
 * and hidden reinforcement pools.
 */
export interface PublicCatalog {
  readonly manifest: CampaignManifest;
  readonly scenarioId: ScenarioId;
  readonly scenarioName: string;
  readonly scenarioDescription?: string;
  readonly scenarioDifficultyLabel?: string;
  readonly scenarioRecommendedTutorial?: boolean;
  readonly scenarioEstimatedMinutes?: string;
  readonly scenarioSetupMode?: ScenarioDef["setupMode"];
  readonly scenarioBriefing?: ScenarioBriefingDef;
  readonly scenarioAssetRefs?: ScenarioDef["assetRefs"];
  readonly campaignScenarios?: readonly PublicScenarioSummary[];
  readonly turnLimit: number;
  readonly ruleset: RulesetConfig;
  readonly systems: readonly StarSystemDef[];
  readonly populationHomeworldIds?: readonly string[];
  /** Public Galactic province definitions (including taxScheduleSlot & capitalPlanetId). */
  readonly provinces?: readonly PublicProvinceSummary[];
  readonly speciesProfiles: readonly SpeciesProfileDef[];
  readonly sentryFallbacks?: { readonly one: string; readonly two: string };
  readonly creatures: readonly CreatureDef[];
  readonly factions: readonly FactionDef[];
  /** Scenario roster without deployment or reserve assignments. */
  readonly scenarioOperativeIds?: readonly string[];
  readonly characters: readonly CharacterDef[];
  readonly units: readonly UnitTemplateDef[];
  readonly missions: readonly MissionDef[];
  readonly possessions: readonly PossessionDef[];
  readonly transports: readonly TransportDef[];
  /** Public Action Deck card definitions (card IDs & section letters; NEVER private draw order). */
  readonly actionCards?: readonly ActionCardDef[];
  readonly victoryConditionAst?: ScenarioDef["victoryConditionAst"];
  readonly initialLoyaltyByPlanet?: Readonly<Record<string, number>>;
  readonly victorySchedule: VictoryScheduleDef;
  readonly instantVictory?: ScenarioDef["instantVictory"];
  // Province-only public catalog fields (omitted on Tier 1/3)
  readonly entrySystems?: readonly PublicEntrySystemSummary[];
  readonly sovereigns?: readonly SovereignDef[];
  readonly royalHomePlanetIds?: readonly PlanetId[];
  readonly expandedDiceRows?: readonly ExpandedDiceRowDef[];
  readonly substituteTemplates?: readonly CharacterDef[];
  readonly substituteCapsByRole?: Readonly<Record<Role, {
    readonly maxTotalOperatives: number;
    readonly maxConcurrentSubstitutes: number;
  }>>;
  readonly populationHomeworlds?: Readonly<Record<EntityId, readonly PlanetId[]>>;
  readonly provinceSetup?: PublicProvinceSetup;
  readonly specialPurchaseCapsByRole?: Readonly<Record<Role, SpecialPurchaseCaps>>;
  readonly startingForceCountsByRole?: Readonly<Record<Role, Readonly<Record<UnitTemplateId, number>>>>;
  readonly startingForceAffinitiesByRole?: Readonly<
    Record<Role, Readonly<Record<UnitTemplateId, Readonly<Partial<Record<EnvironType, number>>>>>>
  >;
  readonly scheduledReinforcements?: readonly ReinforcementDef[];
}

/** Aggregate effective-only base adjustments without exposing the declared inventory. */
export function detectionBaseDelta(items: PublicCatalog["possessions"], declared: readonly string[]): number {
  let delta = 0;
  for (const item of items) {
    if (!declared.includes(item.id)) continue;
    for (const mode of item.modes) {
      if (mode.trigger !== "on_detection_check" && mode.trigger !== "passive") continue;
      for (const effect of mode.effects) {
        if (effect.kind === "modify_pdb_level" && effect.effectiveOnly) delta += effect.delta;
      }
    }
  }
  return delta;
}
