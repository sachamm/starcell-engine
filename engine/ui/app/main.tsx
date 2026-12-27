import { render } from "preact";
import { StarSystemHeuristicAgent } from "../../ai/index.js";
import type { OpaqueSaveBlob, Role, SeatClient, SessionStorageClient } from "../../core/client.js";
import { createStarSystemSession } from "../../rules/star-system.js";
import { App } from "./App.js";
import { loadBundledMinimalSandboxCampaign } from "./campaign-bundle.js";
import type {
  SeatClientFactory,
  SeatClientFactoryOptions,
  SeatSession,
} from "./client-factory.js";
import { createFixtureSeatSession } from "./fixture-client.js";
import { findLegalPassAction } from "../view-model/live-decision.js";

export interface MountStarcellAppOptions {
  readonly clientFactory?: SeatClientFactory;
}

const FIXED_AI_STEP_DELAY_MS = 16;
const MAX_AI_STEPS_PER_BURST = 32;
const MAX_CONSECUTIVE_AI_FAILURES = 3;

/**
 * Sole UI composition root permitted by `scripts/check-boundaries.ts` to construct
 * `createStarSystemSession` (LocalGameHost) and `StarSystemHeuristicAgent`.
 * Strictly exposes only the human player's bound `SeatClient<R>`, browser-safe
 * `legalFor` / `RulesQuerySet`, and `SessionStorageClient`.
 */
export function createLiveSoloSeatSession(options: SeatClientFactoryOptions): SeatSession<Role> {
  const campaign = loadBundledMinimalSandboxCampaign();
  const validScenarioId = campaign.scenarios.some((s) => s.id === options.scenarioId)
    ? options.scenarioId
    : "scn_spark";
  const humanRole: Role = options.role;
  const aiRole: Role = humanRole === "insurgent" ? "hegemony" : "insurgent";
  const effectiveSeed = options.seed.trim().length > 0 ? options.seed.trim() : "starcell-solo-seed-1";

  const live = createStarSystemSession(campaign, validScenarioId, effectiveSeed, {
    sessionMode: "solo",
    humanRole,
  });

  const humanClient: SeatClient<Role> =
    humanRole === "insurgent" ? live.insurgentClient : live.hegemonyClient;
  const aiClient: SeatClient<Role> =
    aiRole === "insurgent" ? live.insurgentClient : live.hegemonyClient;

  const aiAgent = new StarSystemHeuristicAgent({
    id: `heuristic_${aiRole}`,
    role: aiRole,
    seed: `${effectiveSeed}:ai:${aiRole}`,
  });

  let disposed = false;
  let aiBusy = false;
  let consecutiveFailures = 0;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;

  const runAiTurnBurst = async (): Promise<void> => {
    if (disposed || aiBusy || consecutiveFailures >= MAX_CONSECUTIVE_AI_FAILURES) {
      return;
    }
    aiBusy = true;
    let shouldReschedule = false;
    try {
      for (let step = 0; step < MAX_AI_STEPS_PER_BURST && !disposed; step += 1) {
        const aiView = await aiClient.getView();
        if (disposed || aiView.observed.phase === "game_over") {
          break;
        }
        const prompt = aiView.observed.visiblePrompts?.find((p) => p.role === aiRole);
        if (prompt === undefined) {
          break;
        }
        const legal = live.kernel.intents.legalFor(aiView.observed, prompt, aiView.catalog);
        const action = aiAgent.selectDecision({
          observed: aiView.observed,
          prompt,
          legal,
          catalog: aiView.catalog,
          queries: live.queries,
        });
        const res = await aiClient.submit({
          expectedView: aiView.view,
          promptId: prompt.promptId,
          action,
        });
        if (res.ok) {
          consecutiveFailures = 0;
          continue;
        }
        if (res.code === "STALE_REVISION") {
          continue;
        }
        // Fallback once to a legal pass action before counting a hard failure
        const fallbackPass = findLegalPassAction(legal);
        if (fallbackPass !== null) {
          const fallbackRes = await aiClient.submit({
            expectedView: aiView.view,
            promptId: prompt.promptId,
            action: fallbackPass,
          });
          if (fallbackRes.ok) {
            consecutiveFailures = 0;
            continue;
          }
        }
        consecutiveFailures += 1;
        break;
      }
      // Schedule another tick only if we haven't hit the failure cap and AI still has a prompt
      if (!disposed && consecutiveFailures < MAX_CONSECUTIVE_AI_FAILURES) {
        const followUp = await aiClient.getView();
        if (
          !disposed &&
          followUp.observed.phase !== "game_over" &&
          followUp.observed.visiblePrompts?.some((p) => p.role === aiRole)
        ) {
          shouldReschedule = true;
        }
      }
    } catch {
      consecutiveFailures += 1;
    } finally {
      aiBusy = false;
    }

    if (shouldReschedule && !disposed && consecutiveFailures < MAX_CONSECUTIVE_AI_FAILURES) {
      scheduleAiStep();
    }
  };

  const scheduleAiStep = (): void => {
    if (disposed || pendingTimer !== null || consecutiveFailures >= MAX_CONSECUTIVE_AI_FAILURES) {
      return;
    }
    const backoffDelay =
      consecutiveFailures === 0
        ? FIXED_AI_STEP_DELAY_MS
        : FIXED_AI_STEP_DELAY_MS * (1 << consecutiveFailures);
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      void runAiTurnBurst();
    }, backoffDelay);
  };

  const unsubscribeAi = aiClient.subscribe((update) => {
    if (
      !disposed &&
      update.observed.phase !== "game_over" &&
      update.observed.visiblePrompts?.some((p) => p.role === aiRole)
    ) {
      scheduleAiStep();
    }
  });

  const wrappedStorage: SessionStorageClient = {
    exportSave: () => live.storageClient.exportSave(),
    importSave: async (blob: OpaqueSaveBlob) => {
      await live.storageClient.importSave(blob);
      scheduleAiStep();
    },
  };

  // Trigger initial check in case the AI acts first in the scenario (e.g., setup.placeForces)
  scheduleAiStep();

  return {
    client: humanClient,
    storage: wrappedStorage,
    mode: "live",
    modeLabel: `Live Solo vs. AI (${aiRole === "hegemony" ? "Hegemony" : "Insurgent"} AI)`,
    legalFor: (view, prompt, catalog) => live.kernel.intents.legalFor(view, prompt, catalog),
    queries: live.queries,
    dispose: () => {
      disposed = true;
      unsubscribeAi();
      if (pendingTimer !== null) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
    },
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
