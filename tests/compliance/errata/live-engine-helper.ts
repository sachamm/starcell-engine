import path from "node:path";
import type { CampaignPack } from "../../../engine/core/campaign.js";
import type { RulesetConfig } from "../../../engine/core/config.js";
import { LocalGameHost } from "../../../engine/core/host.js";
import type { ScenarioId } from "../../../engine/core/ids.js";
import type { GameState } from "../../../engine/core/state.js";
import { loadCampaignPackFromDir } from "../../../engine/loader/node.js";
import type { HandlerServices, RulesKernel } from "../../../engine/rules/contracts.js";
import { createStarSystemGameState } from "../../../engine/rules/setup.js";
import { buildPublicCatalog, createStarSystemKernel } from "../../../engine/rules/star-system.js";

let cachedCampaign: CampaignPack | null = null;

export function loadSandboxCampaign(): CampaignPack {
  if (cachedCampaign === null) {
    const dir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(dir);
    if (!loaded.ok) {
      throw new Error(`Failed to load minimal-sandbox: ${loaded.errors.join("; ")}`);
    }
    cachedCampaign = loaded.value;
  }
  return cachedCampaign;
}

export interface LiveEngineHarness {
  readonly campaign: CampaignPack;
  readonly kernel: RulesKernel;
  readonly services: HandlerServices;
  readonly state: GameState;
}

export function createLiveEngineHarness(
  scenarioId: ScenarioId = "scn_flashpoint",
  seed: string | number = 101,
  rulesetConfig?: RulesetConfig,
): LiveEngineHarness {
  const campaign = loadSandboxCampaign();
  const scenario = campaign.scenarios.find((s) => s.id === scenarioId);
  if (scenario === undefined) {
    throw new Error(`Scenario "${scenarioId}" not found in minimal-sandbox.`);
  }
  const effectiveRuleset = rulesetConfig ?? scenario.ruleset;
  const kernel = createStarSystemKernel(campaign, effectiveRuleset);
  const state = createStarSystemGameState({
    campaign,
    scenarioId,
    seed,
    rulesetConfig: effectiveRuleset,
  });
  const services: HandlerServices = {
    context: kernel.context,
    profiles: kernel.profiles,
    modifiers: kernel.modifiers,
  };
  return { campaign, kernel, services, state };
}

export function createHostedLiveState(
  campaign: CampaignPack,
  kernel: RulesKernel,
  state: GameState,
): LocalGameHost {
  const catalog = buildPublicCatalog(campaign, state.scenarioId, kernel.context.ruleset.config);
  return new LocalGameHost(state, {
    kernel,
    catalog,
    sessionMode: "solo",
    humanRole: "insurgent",
  });
}
