import type { CampaignPack } from "../../core/campaign.js";
import { validateCampaignPack } from "../../loader/validate.js";
import campaignManifestJson from "../../../examples/minimal-sandbox/campaign.json";
import charactersJson from "../../../examples/minimal-sandbox/data/characters/characters.json";
import actionDeckJson from "../../../examples/minimal-sandbox/data/events/action-deck.json";
import factionsJson from "../../../examples/minimal-sandbox/data/factions/factions.json";
import sysAlphaJson from "../../../examples/minimal-sandbox/data/galaxy/sys_alpha.json";
import missionsJson from "../../../examples/minimal-sandbox/data/missions/missions.json";
import possessionsJson from "../../../examples/minimal-sandbox/data/possessions/possessions.json";
import scnFlashpointJson from "../../../examples/minimal-sandbox/data/scenarios/scn_flashpoint.json";
import scnSparkJson from "../../../examples/minimal-sandbox/data/scenarios/scn_spark.json";
import unitsJson from "../../../examples/minimal-sandbox/data/units/units.json";

/**
 * Browser-safe static campaign pack assembler for `examples/minimal-sandbox`.
 * Zero `node:*` imports: uses Vite static JSON imports and validates through
 * the browser-safe `validateCampaignPack` entrypoint.
 */

export interface BundledScenarioOption {
  readonly id: string;
  readonly label: string;
}

export const BUNDLED_SCENARIO_OPTIONS: readonly BundledScenarioOption[] = [
  { id: "scn_spark", label: "First Spark in Alpha (scn_spark)" },
  { id: "scn_flashpoint", label: "Alpha Flashpoint (scn_flashpoint)" },
];

let cachedMinimalSandbox: CampaignPack | null = null;

export function loadBundledMinimalSandboxCampaign(): CampaignPack {
  if (cachedMinimalSandbox !== null) {
    return cachedMinimalSandbox;
  }

  const mergedScenarios = {
    scenarios: [
      ...(scnFlashpointJson.scenarios ?? []),
      ...(scnSparkJson.scenarios ?? []),
    ],
  };

  const result = validateCampaignPack({
    manifest: campaignManifestJson,
    galaxy: sysAlphaJson,
    factions: factionsJson,
    characters: charactersJson,
    units: unitsJson,
    missions: missionsJson,
    events: actionDeckJson,
    possessions: possessionsJson,
    scenarios: mergedScenarios,
  });

  if (!result.ok) {
    throw new Error(
      `Bundled minimal-sandbox campaign failed browser validation:\n${result.errors.join("\n")}`,
    );
  }

  cachedMinimalSandbox = result.value;
  return cachedMinimalSandbox;
}
