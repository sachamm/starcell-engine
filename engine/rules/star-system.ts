import { resolveEffectiveUnitTemplate } from "../core/unit-resolve.js";
import type { CampaignPack } from "../core/campaign.js";
import { compareOrdinal, deepCloneJson } from "../core/canonical.js";
import { publicProvinceSummary, publicScenarioSummary, type PublicCatalog } from "../core/catalog.js";
import type { SeatClient, SessionStorageClient } from "../core/client.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG, type RulesetConfig } from "../core/config.js";
import type { DecisionKind } from "../core/decisions.js";
import { LocalGameHost, type TransactionStage } from "../core/host.js";
import type { Role, ScenarioId } from "../core/ids.js";
import type { ReplayHeader } from "../core/replay-types.js";
import { RNG_ALGORITHM, RNG_INITIALIZATION_VERSION } from "../core/rng.js";
import type { GameState } from "../core/state.js";
import { compileRuleset, RulesCompilationError, sha256HexPure } from "./compile.js";
import { composeRulesKernel, RulesCompositionError } from "./compose.js";
import type { ProfileProviders, RulesKernel } from "./contracts.js";
import { createIntentKernel } from "./legal/index.js";
import { ws3bDomainModule } from "./missions/module.js";
import { ws3aDomainModule } from "./politics/module.js";
import { findScenarioDef } from "./politics/state-helpers.js";
import { createRulesQuerySet } from "./queries/index.js";
import type { RulesQuerySet } from "./queries/types.js";
import { createStarSystemGameState } from "./setup.js";

const REQUIRED_PROFILE_PROVIDERS: readonly (keyof ProfileProviders)[] = [
  "movement",
  "detection",
  "defenseFire",
  "military",
  "politics",
  "search",
  "operativeCombat",
  "missions",
];

/**
 * Composes the full Phase 1 Star System `RulesKernel` by compiling the ruleset
 * and combining `ws3aDomainModule` + `ws3bDomainModule` with `createIntentKernel()`.
 * Verifies exhaustive registration of all 16 `ResolutionFrame` kinds, the single
 * `phaseDriver`, and all 8 `ProfileProviders`.
 */
export function createStarSystemKernel(
  campaign: CampaignPack,
  rulesetConfig?: RulesetConfig,
): RulesKernel {
  const effectiveConfig = rulesetConfig ?? DEFAULT_STAR_SYSTEM_RULESET_CONFIG;
  if (effectiveConfig.tier !== "star_system") {
    throw new RulesCompilationError(
      "UNSUPPORTED_TIER",
      `createStarSystemKernel only supports tier "star_system" (received "${effectiveConfig.tier}").`,
    );
  }
  const ruleset = compileRuleset(effectiveConfig);
  const kernel = composeRulesKernel(
    [ws3aDomainModule, ws3bDomainModule],
    { ruleset, campaign },
    createIntentKernel(),
  );

  const missingProfiles = REQUIRED_PROFILE_PROVIDERS.filter(
    (key) => kernel.profiles[key] === undefined,
  );
  if (missingProfiles.length > 0) {
    throw new RulesCompositionError(
      `Missing required ProfileProvider registration(s): ${missingProfiles.join(", ")}.`,
    );
  }

  return kernel;
}

/**
 * Builds the browser-safe `PublicCatalog` for a Star System scenario.
 * Strictly excludes undisclosed scenario placements, private deck order,
 * and hidden reinforcement pools.
 */
export function buildPublicCatalog(
  campaign: CampaignPack,
  scenarioId: ScenarioId,
  ruleset?: RulesetConfig,
): PublicCatalog {
  const scenario = findScenarioDef(campaign, scenarioId);
  const activeSystemSet = new Set(scenario.activeSystemIds);
  const systems =
    activeSystemSet.size > 0
      ? campaign.galaxy.systems.filter((s) => activeSystemSet.has(s.id))
      : campaign.galaxy.systems;

  return {
    manifest: deepCloneJson(campaign.manifest),
    scenarioId: scenario.id,
    scenarioName: scenario.name,
    ...(scenario.description !== undefined ? { scenarioDescription: scenario.description } : {}),
    ...(scenario.difficultyLabel !== undefined ? { scenarioDifficultyLabel: scenario.difficultyLabel } : {}),
    ...(scenario.recommendedTutorial !== undefined ? { scenarioRecommendedTutorial: scenario.recommendedTutorial } : {}),
    ...(scenario.estimatedMinutes !== undefined ? { scenarioEstimatedMinutes: scenario.estimatedMinutes } : {}),
    scenarioSetupMode: scenario.setupMode,
    ...(scenario.briefing !== undefined ? { scenarioBriefing: deepCloneJson(scenario.briefing) } : {}),
    ...(scenario.assetRefs !== undefined ? { scenarioAssetRefs: deepCloneJson(scenario.assetRefs) } : {}),
    campaignScenarios: campaign.scenarios.map(publicScenarioSummary),
    turnLimit: scenario.turnLimit,
    ruleset: deepCloneJson(ruleset ?? scenario.ruleset),
    systems: deepCloneJson(systems),
    ...(campaign.galaxy.populationHomeworlds && {
      populationHomeworldIds: [...new Set(Object.values(campaign.galaxy.populationHomeworlds).flat())],
    }),
    ...(campaign.galaxy.provinces && { provinces: campaign.galaxy.provinces.map(publicProvinceSummary) }),
    speciesProfiles: deepCloneJson(campaign.galaxy.speciesProfiles),
    sentryFallbacks: deepCloneJson(campaign.galaxy.sentryFallbacks),
    creatures: deepCloneJson(campaign.galaxy.creatures),
    factions: deepCloneJson(campaign.factions.factions),
    ...(scenario && { scenarioOperativeIds: [...new Set([
      ...scenario.startingForces.insurgent.operativeIds, ...scenario.startingForces.hegemony.operativeIds,
      ...(scenario.reserveOperativeIds ?? []),
    ])].sort() }),
    characters: deepCloneJson(campaign.characters),
    units: deepCloneJson(campaign.units.map(unit => resolveEffectiveUnitTemplate(unit, (ruleset ?? scenario.ruleset).tier))),
    missions: deepCloneJson(campaign.missions),
    possessions: deepCloneJson(campaign.possessions.possessions),
    transports: deepCloneJson(campaign.possessions.transports),
    actionCards: deepCloneJson(campaign.events),
    victorySchedule: deepCloneJson(scenario.victorySchedule),
    ...(scenario?.victoryConditionAst && {
      victoryConditionAst: deepCloneJson(scenario.victoryConditionAst),
      initialLoyaltyByPlanet: Object.fromEntries(campaign.galaxy.systems.flatMap(sys =>
        sys.planets.map(p => [p.id, scenario.planetOverrides?.[p.id]?.loyalty ??
          (scenario.setupMode === "early_uprising" ? p.earlyStart : p.lateStart)]))),
    }),
    ...(scenario.instantVictory !== undefined
      ? { instantVictory: deepCloneJson(scenario.instantVictory) }
      : {}),
  };
}

export interface CreateStarSystemSessionOptions {
  readonly rulesetConfig?: RulesetConfig;
  readonly sessionMode?: "solo" | "pvp";
  readonly humanRole?: Role;
  readonly undoAllowlist?: ReadonlySet<DecisionKind>;
  readonly replayHeader?: Partial<ReplayHeader>;
  readonly onFaultTestHook?: (stage: TransactionStage, workingState: GameState) => void;
  /**
   * When true (default), advances the newly created host to its first actionable
   * decision window via `host.bootstrap()`.
   */
  readonly autoBootstrap?: boolean;
}

export interface StarSystemSession {
  readonly host: LocalGameHost;
  readonly kernel: RulesKernel;
  readonly catalog: PublicCatalog;
  readonly queries: RulesQuerySet;
  readonly insurgentClient: SeatClient<"insurgent">;
  readonly hegemonyClient: SeatClient<"hegemony">;
  readonly storageClient: SessionStorageClient;
}

function normalizeSessionSeed(seed: string | number): string | number {
  if (typeof seed === "number") {
    return seed;
  }
  if (/^[0-9a-f]{32}$/i.test(seed)) {
    return seed.toLowerCase();
  }
  return sha256HexPure(seed).slice(0, 32);
}

/**
 * Composition root for a live Phase 1 Star System session.
 * Wires `createStarSystemGameState`, `createStarSystemKernel`, `buildPublicCatalog`,
 * `LocalGameHost`, `createRulesQuerySet`, and bound `SeatClient<R>` handles.
 */
export function createStarSystemSession(
  campaign: CampaignPack,
  scenarioId: ScenarioId,
  seed: string | number,
  options: CreateStarSystemSessionOptions = {},
): StarSystemSession {
  const scenario = findScenarioDef(campaign, scenarioId);
  const effectiveRuleset = options.rulesetConfig ?? scenario.ruleset;
  if (effectiveRuleset.tier !== "star_system") {
    throw new RulesCompilationError(
      "UNSUPPORTED_TIER",
      `createStarSystemSession only supports tier "star_system" (received "${effectiveRuleset.tier}").`,
    );
  }
  const kernel = createStarSystemKernel(campaign, effectiveRuleset);
  const catalog = buildPublicCatalog(campaign, scenarioId, kernel.context.ruleset.config);
  const normalizedSeed = normalizeSessionSeed(seed);
  const initialState = createStarSystemGameState({
    campaign,
    scenarioId,
    seed: normalizedSeed,
    rulesetConfig: effectiveRuleset,
  });

  const expectedDeckMultiset = [...campaign.events].map((card) => card.id).sort(compareOrdinal);
  const replayHeader: Partial<ReplayHeader> = {
    campaignId: campaign.manifest.id,
    campaignVersion: campaign.manifest.version,
    scenarioId: scenario.id,
    rulesFingerprint: kernel.context.ruleset.fingerprint,
    ...(initialState.campaignFingerprint !== undefined
      ? { campaignFingerprint: initialState.campaignFingerprint }
      : {}),
    rng: {
      algorithm: RNG_ALGORITHM,
      initializationVersion: RNG_INITIALIZATION_VERSION,
      seed: initialState.rng.seed,
    },
    ...options.replayHeader,
  };

  const createGenesisState = (genesisSeed: string, genesisScenarioId: ScenarioId): GameState => {
    const genesisInit = createStarSystemGameState({
      campaign,
      scenarioId: genesisScenarioId,
      seed: normalizeSessionSeed(genesisSeed),
      rulesetConfig: effectiveRuleset,
    });
    if (options.autoBootstrap === false) {
      return genesisInit;
    }
    const genesisHeader: Partial<ReplayHeader> = {
      ...replayHeader,
      scenarioId: genesisScenarioId,
      rng: {
        algorithm: RNG_ALGORITHM,
        initializationVersion: RNG_INITIALIZATION_VERSION,
        seed: genesisInit.rng.seed,
      },
    };
    const bootHost = new LocalGameHost(genesisInit, {
      kernel,
      catalog,
      sessionMode: options.sessionMode ?? "solo",
      humanRole: options.humanRole ?? campaign.manifest.defaultPlayerRole,
      expectedDeckMultiset,
      replayHeader: genesisHeader,
      ...(options.undoAllowlist !== undefined ? { undoAllowlist: options.undoAllowlist } : {}),
    });
    const boot = bootHost.bootstrap();
    if (!boot.ok) {
      throw new Error(
        `Failed to bootstrap authoritative genesis state: ${boot.code}: ${boot.message}`,
      );
    }
    return bootHost.getStateSnapshot();
  };

  const host = new LocalGameHost(initialState, {
    kernel,
    catalog,
    sessionMode: options.sessionMode ?? "solo",
    humanRole: options.humanRole ?? campaign.manifest.defaultPlayerRole,
    expectedDeckMultiset,
    replayHeader,
    createGenesisState,
    ...(options.undoAllowlist !== undefined ? { undoAllowlist: options.undoAllowlist } : {}),
    ...(options.onFaultTestHook !== undefined ? { onFaultTestHook: options.onFaultTestHook } : {}),
  });

  if (options.autoBootstrap !== false) {
    const boot = host.bootstrap();
    if (!boot.ok) {
      throw new Error(`Failed to bootstrap Star System session: ${boot.code}: ${boot.message}`);
    }
  }

  return {
    host,
    kernel,
    catalog,
    queries: createRulesQuerySet(kernel.profiles),
    insurgentClient: host.createSeatClient("insurgent"),
    hegemonyClient: host.createSeatClient("hegemony"),
    storageClient: host.createSessionStorageClient(),
  };
}
