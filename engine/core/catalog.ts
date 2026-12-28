import type {
  ActionCardDef,
  CampaignManifest,
  CharacterDef,
  CreatureDef,
  FactionDef,
  MissionDef,
  PossessionDef,
  ProvinceDef,
  ScenarioDef,
  SpeciesProfileDef,
  StarSystemDef,
  TransportDef,
  UnitTemplateDef,
  VictoryScheduleDef,
} from "./campaign.js";
import type { RulesetConfig } from "./config.js";
import type { ScenarioId } from "./ids.js";

export type PublicProvinceSummary = Pick<
  ProvinceDef,
  "id" | "name" | "capitalPlanetId" | "taxScheduleSlot" | "adjacentProvinceIds"
>;

export function publicProvinceSummary({
  id, name, capitalPlanetId, taxScheduleSlot, adjacentProvinceIds,
}: ProvinceDef): PublicProvinceSummary {
  return { id, name, capitalPlanetId, taxScheduleSlot, adjacentProvinceIds: [...adjacentProvinceIds] };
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
