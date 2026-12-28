import type {
  ActionCardDef,
  CampaignManifest,
  CharacterDef,
  CreatureDef,
  FactionDef,
  MissionDef,
  PossessionDef,
  ScenarioDef,
  SpeciesProfileDef,
  StarSystemDef,
  TransportDef,
  UnitTemplateDef,
  VictoryScheduleDef,
} from "./campaign.js";
import type { RulesetConfig } from "./config.js";
import type { ScenarioId } from "./ids.js";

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
  readonly speciesProfiles: readonly SpeciesProfileDef[];
  readonly creatures: readonly CreatureDef[];
  readonly factions: readonly FactionDef[];
  readonly characters: readonly CharacterDef[];
  readonly units: readonly UnitTemplateDef[];
  readonly missions: readonly MissionDef[];
  readonly possessions: readonly PossessionDef[];
  readonly transports: readonly TransportDef[];
  /** Public Action Deck card definitions (card IDs & section letters; NEVER private draw order). */
  readonly actionCards?: readonly ActionCardDef[];
  readonly victorySchedule: VictoryScheduleDef;
  readonly instantVictory?: ScenarioDef["instantVictory"];
}
