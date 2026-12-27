import { render } from "preact";
import { StarSystemHeuristicAgent } from "../../ai/index.js";
import type { Role, SeatClient } from "../../core/client.js";
import { createStarSystemSession } from "../../rules/star-system.js";
import {
  createIndependentAgentSeed,
  createSoloAiDriver,
  createSoloSessionStorageWrapper,
  createTrustedLocalPersistence,
  type SoloAiAgentLike,
} from "../view-model/solo-controller.js";
import { App } from "./App.js";
import { loadBundledMinimalSandboxCampaign } from "./campaign-bundle.js";
import type {
  SeatClientFactory,
  SeatClientFactoryOptions,
  SeatSession,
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

/**
 * Sole UI composition root permitted by `scripts/check-boundaries.ts` to construct
 * `createStarSystemSession` (LocalGameHost) and `StarSystemHeuristicAgent`.
 * Strictly exposes only the human player's bound `SeatClient<R>`, browser-safe
 * `legalFor` / `RulesQuerySet`, and trusted local persistence wrappers.
 */
export function createLiveSoloSeatSession(options: LiveSoloSessionOptions): SeatSession<Role> {
  const campaign = loadBundledMinimalSandboxCampaign();
  const validScenarioId = campaign.scenarios.some((s) => s.id === options.scenarioId)
    ? options.scenarioId
    : "scn_spark";
  const humanRole: Role = options.role;
  const aiRole: Role = humanRole === "insurgent" ? "hegemony" : "insurgent";
  const effectiveSeed =
    options.seed.trim().length > 0 ? options.seed.trim() : "starcell-solo-seed-1";
  let activeAgentSeed: string | undefined = generateIndependentAgentSeed();

  const live = createStarSystemSession(campaign, validScenarioId, effectiveSeed, {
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
      : new StarSystemHeuristicAgent({
          id: `heuristic_${aiRole}`,
          role: aiRole,
          seed: activeAgentSeed,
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

  // Trigger initial check in case the AI acts first in the scenario (e.g., setup.placeForces)
  aiDriver.scheduleAiStep();

  return {
    client: humanClient,
    storage: wrappedStorage,
    localPersistence,
    mode: "live",
    modeLabel: `Live Solo vs. AI (${aiRole === "hegemony" ? "Hegemony" : "Insurgent"} AI)`,
    legalFor: (view, prompt, catalog) => live.kernel.intents.legalFor(view, prompt, catalog),
    queries: live.queries,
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

export function mountStarcellApp(
  container: HTMLElement,
  options: MountStarcellAppOptions = {},
): void {
  const factory = options.clientFactory ?? defaultSeatClientFactory;
  render(<App clientFactory={factory} />, container);
}

if (typeof document !== "undefined") {
  const root = document.getElementById("app");
  if (root !== null) {
    mountStarcellApp(root);
  }
}
