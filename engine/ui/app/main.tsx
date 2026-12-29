import { render } from "preact";
import { createStarSystemAiAgent } from "../../ai/index.js";
import type { Role, SeatClient } from "../../core/client.js";
import type { RulesetConfig } from "../../core/config.js";
import { getStarSystemReferenceTables } from "../../rules/queries/index.js";
import { createStarSystemSession } from "../../rules/star-system.js";
import { VARIANT_CATALOG_LIST } from "../../rules/variants/catalog.js";
import {
  createIndependentAgentSeed,
  createSoloAiDriver,
  createSoloSessionStorageWrapper,
  createTrustedLocalPersistence,
  type SoloAiAgentLike,
} from "../view-model/solo-controller.js";
import { App } from "./App.js";
import { loadBundledCampaignPack } from "./campaign-bundle.js";
import type {
  AppStaticMetadata,
  SeatClientFactory,
  SeatClientFactoryOptions,
  SeatSession,
  StarSystemRulesetOverrides,
  UiVariantMeta,
} from "./client-factory.js";
import { createFixtureSeatSession } from "./fixture-client.js";

export interface MountStarcellAppOptions {
  readonly clientFactory?: SeatClientFactory;
}

export interface LiveSoloSessionOptions extends SeatClientFactoryOptions {
  readonly aiAgentFactory?: (params: {
    readonly id: string;
    readonly role: Role;
    readonly seed: string;
  }) => SoloAiAgentLike;
  readonly stepDelayMs?: number;
}

/**
 * Generates an independent 128-bit hex agentSeed using browser CSPRNG (`crypto.getRandomValues`),
 * strictly decoupled from the authoritative `matchSeed` (ADR 0004 D3 / V9).
 */
export function generateIndependentAgentSeed(
  getRandomValues: (array: Uint8Array) => Uint8Array = (arr) => globalThis.crypto.getRandomValues(arr),
): string {
  return createIndependentAgentSeed(getRandomValues);
}

function mergeRulesetOverrides(
  base: RulesetConfig,
  overrides: StarSystemRulesetOverrides | undefined,
): RulesetConfig {
  if (overrides === undefined) {
    return base;
  }
  return {
    ...base,
    corrections: {
      ...base.corrections,
      ...(overrides.scannerVsLevel0Mode !== undefined ? { scannerVsLevel0Mode: overrides.scannerVsLevel0Mode } : {}),
      ...(overrides.possessionClassification !== undefined ? { possessionClassification: overrides.possessionClassification } : {}),
      ...(overrides.detectionDeclineMode !== undefined ? { detectionDeclineMode: overrides.detectionDeclineMode } : {}),
      ...(overrides.sameCardLoyaltyAndRebellion !== undefined ? { sameCardLoyaltyAndRebellion: overrides.sameCardLoyaltyAndRebellion } : {}),
    },
    visibility: {
      ...base.visibility,
      ...(overrides.possessionCountsVisible !== undefined ? { possessionCountsVisible: overrides.possessionCountsVisible } : {}),
    },
    variantFlags: {
      ...base.variantFlags,
      ...(overrides.keepMobileRevealed !== undefined ? { keepMobileRevealed: overrides.keepMobileRevealed } : {}),
      ...(overrides.rebellionControlIgnoresPdb !== undefined ? { rebellionControlIgnoresPdb: overrides.rebellionControlIgnoresPdb } : {}),
    },
  };
}

/**
 * Sole UI composition root permitted by `scripts/check-boundaries.ts` to construct
 * `createStarSystemSession` (LocalGameHost), `createStarSystemAiAgent`, and pass
 * read-only `VARIANT_CATALOG_LIST` metadata into `<App />`.
 */
export function createLiveSoloSeatSession(options: LiveSoloSessionOptions): SeatSession<Role> {
  const campaign = loadBundledCampaignPack();
  const playableStarSystemScenarios = campaign.scenarios.filter(
    (s) => s.ruleset.tier === "star_system",
  );
  const matchedScenario =
    playableStarSystemScenarios.find((s) => s.id === options.scenarioId) ??
    playableStarSystemScenarios[0] ??
    campaign.scenarios[0]!;
  const validScenarioId = matchedScenario.id;
  const effectiveRuleset = mergeRulesetOverrides(matchedScenario.ruleset, options.rulesetOverrides);
  const humanRole: Role = options.role;
  const aiRole: Role = humanRole === "insurgent" ? "hegemony" : "insurgent";
  const aiDifficulty = options.aiDifficulty ?? "standard";
  const aiPersonality = options.aiPersonality ?? "balanced";
  const effectiveSeed =
    options.seed.trim().length > 0 ? options.seed.trim() : "starcell-solo-seed-1";
  let activeAgentSeed: string | undefined = generateIndependentAgentSeed();

  const live = createStarSystemSession(campaign, validScenarioId, effectiveSeed, {
    rulesetConfig: effectiveRuleset,
    sessionMode: "solo",
    humanRole,
  });

  const humanClient: SeatClient<Role> =
    humanRole === "insurgent" ? live.insurgentClient : live.hegemonyClient;
  const aiClient: SeatClient<Role> =
    aiRole === "insurgent" ? live.insurgentClient : live.hegemonyClient;

  const aiAgent: SoloAiAgentLike =
    options.aiAgentFactory !== undefined
      ? options.aiAgentFactory({
          id: `heuristic_${aiRole}`,
          role: aiRole,
          seed: activeAgentSeed,
        })
      : createStarSystemAiAgent({
          id: `heuristic_${aiRole}`,
          role: aiRole,
          seed: activeAgentSeed,
          difficulty: aiDifficulty,
          personality: aiPersonality,
        });

  const aiDriver = createSoloAiDriver({
    aiRole,
    aiClient,
    aiAgent,
    legalFor: (view, prompt, catalog) => live.kernel.intents.legalFor(view, prompt, catalog),
    queries: live.queries,
    scheduler: {
      schedule: (cb, ms) => setTimeout(cb, ms),
      cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    ...(options.stepDelayMs !== undefined ? { baseStepDelayMs: options.stepDelayMs } : {}),
  });

  const onAfterImport = () => {
    aiDriver.resetRetryBudget();
    aiDriver.scheduleAiStep();
  };

  const agentContinuationBridge = {
    get: () => live.host.getAgentContinuation(),
    set: (continuation: Readonly<Record<string, unknown>> | undefined) => {
      live.host.setAgentContinuation(continuation);
    },
  };

  const agentSeedBridge = {
    get: () => activeAgentSeed,
    set: (nextSeed: string | undefined) => {
      if (nextSeed !== undefined && nextSeed.length > 0) {
        activeAgentSeed = nextSeed;
      }
    },
  };

  const wrappedStorage = createSoloSessionStorageWrapper(
    live.storageClient,
    aiAgent,
    onAfterImport,
    agentContinuationBridge,
    agentSeedBridge,
  );

  const localPersistence = createTrustedLocalPersistence({
    hostStorage: live.storageClient,
    aiAgent,
    agentSeed: agentSeedBridge,
    agentContinuationBridge,
    getDefaultStorage: () =>
      typeof window !== "undefined" && window.localStorage !== undefined
        ? window.localStorage
        : null,
    onAfterImport,
  });

  aiDriver.scheduleAiStep();

  const concede = async (): Promise<boolean> => {
    const res = live.host.concede(humanRole);
    return res.ok;
  };

  return {
    client: humanClient,
    storage: wrappedStorage,
    localPersistence,
    mode: "live",
    modeLabel: `Live Solo vs. AI (${aiRole === "hegemony" ? "Hegemony" : "Insurgent"} · ${aiDifficulty})`,
    aiDifficulty,
    aiPersonality,
    legalFor: (view, prompt, catalog) => live.kernel.intents.legalFor(view, prompt, catalog),
    queries: live.queries,
    concede,
    onAiStatusChange: aiDriver.onStatusChange,
    retryAiTurn: aiDriver.retryAiTurn,
    dispose: aiDriver.dispose,
  };
}

/**
 * Default SeatClientFactory: Live Solo vs. AI by default, or Fixture Preview when
 * `options.mode === "fixtures"`.
 */
export const defaultSeatClientFactory: SeatClientFactory = (options) =>
  options.mode === "fixtures"
    ? createFixtureSeatSession(options)
    : createLiveSoloSeatSession(options);

function buildStaticMetadata(): AppStaticMetadata {
  const variantCatalog: readonly UiVariantMeta[] = VARIANT_CATALOG_LIST.map((v) => ({
    id: v.id,
    flag: v.flag,
    applicableTiers: v.applicableTiers,
    profiles: v.profiles,
    dependencies: v.dependencies,
    conflicts: v.conflicts,
    supersededBy: v.supersededBy,
    summary: v.summary,
  }));
  return {
    variantCatalog,
    referenceTables: getStarSystemReferenceTables(),
  };
}

export function mountStarcellApp(
  container: HTMLElement,
  options: MountStarcellAppOptions = {},
): void {
  const factory = options.clientFactory ?? defaultSeatClientFactory;
  const staticMeta = buildStaticMetadata();
  render(<App clientFactory={factory} staticMeta={staticMeta} />, container);
}

if (typeof document !== "undefined") {
  const root = document.getElementById("app");
  if (root !== null) {
    mountStarcellApp(root);
  }
}
