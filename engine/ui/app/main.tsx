import type { CampaignPack } from "../../core/campaign.js";
import { render } from "preact";
import AiWorker from "../worker/ai-worker.ts?worker&inline";
import { BUNDLED_CAMPAIGN_PACK } from "virtual:starcell-campaign-host";
import { LocalGameHost } from "../../core/host.js";
import { sha256Hex } from "../../core/scv3-codec.js";
import type { SessionStorageClient, GameAction } from "../../core/client.js";
import { buildLegalActionSpace } from "../../rules/forward-model/legal-space.js";
import { configureSaveCampaign, inspectSaveCompatibility } from "./storage.js";
import { compileRuleset, computeCanonicalFingerprint } from "../../rules/compile.js";
import { createProvinceInitialState } from "../../rules/province/session.js";
import { composeProvinceKernel } from "../../rules/province/kernel.js";
import {
  createProvinceAiAgent,
  createCandidateLegalActionSpace,
  createDecisionContext,
  createStarSystemAiAgent,
  resolveProvinceAiProfileConfig,
  type WorkerAiRequest,
  type WorkerAiResponse,
} from "../../ai/index.js";
import type { Role, SeatClient } from "../../core/client.js";
import type { RulesetConfig } from "../../core/config.js";
import {
  getStarSystemReferenceTables,
  getReferenceTables,
  createRulesQuerySet,
} from "../../rules/queries/index.js";
import { createStarSystemSession, buildPublicCatalog } from "../../rules/star-system.js";
import { VARIANT_CATALOG_LIST } from "../../rules/variants/catalog.js";
import {
  createIndependentAgentSeed,
  createHumanSeatPublicationAdapter,
  type AiWorkerPort,
  createSoloAiDriver,
  createSoloSessionStorageWrapper,
  createTrustedLocalPersistence,
  type SoloAiAgentLike,
} from "../view-model/solo-controller.js";
import { App } from "./App.js";
import { checkRulesetCompatibility } from "./client-factory.js";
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
      ...(overrides.scannerVsLevel0Mode !== undefined
        ? { scannerVsLevel0Mode: overrides.scannerVsLevel0Mode }
        : {}),
      ...(overrides.possessionClassification !== undefined
        ? { possessionClassification: overrides.possessionClassification }
        : {}),
      ...(overrides.detectionDeclineMode !== undefined
        ? { detectionDeclineMode: overrides.detectionDeclineMode }
        : {}),
      ...(overrides.sameCardLoyaltyAndRebellion !== undefined
        ? { sameCardLoyaltyAndRebellion: overrides.sameCardLoyaltyAndRebellion }
        : {}),
    },
    visibility: {
      ...base.visibility,
      ...(overrides.possessionCountsVisible !== undefined
        ? { possessionCountsVisible: overrides.possessionCountsVisible }
        : {}),
    },
    variantFlags: {
      ...base.variantFlags,
      ...(overrides.keepMobileRevealed !== undefined
        ? { keepMobileRevealed: overrides.keepMobileRevealed }
        : {}),
      ...(overrides.rebellionControlIgnoresPdb !== undefined
        ? { rebellionControlIgnoresPdb: overrides.rebellionControlIgnoresPdb }
        : {}),
    },
  };
}

/**
 * Sole UI composition root permitted by `scripts/check-boundaries.ts` to construct
 * `createStarSystemSession` (LocalGameHost), `createStarSystemAiAgent`, and pass
 * read-only `VARIANT_CATALOG_LIST` metadata into `<App />`.
 */
export function createLiveSoloSeatSession(options: LiveSoloSessionOptions): SeatSession<Role> {
  const campaign: CampaignPack = BUNDLED_CAMPAIGN_PACK;
  const compatibility = checkRulesetCompatibility(options.rulesetOverrides);
  if (!compatibility.ok) throw new Error(compatibility.code);
  const playableScenarios = campaign.scenarios.filter(
    (s) => s.ruleset.tier === "star_system" || s.ruleset.tier === "province",
  );
  const matchedScenario = playableScenarios.find((s) => s.id === options.scenarioId) ?? playableScenarios[0];
  if (!matchedScenario) throw new Error("No playable scenarios in this campaign.");
  const validScenarioId = matchedScenario.id;
  const effectiveRuleset = mergeRulesetOverrides(matchedScenario.ruleset, options.rulesetOverrides);
  const humanRole: Role = options.role;
  const aiRole: Role = humanRole === "insurgent" ? "hegemony" : "insurgent";
  const aiDifficulty = options.aiDifficulty ?? "standard";
  const aiPersonality = options.aiPersonality ?? "balanced";
  const effectiveSeed = options.seed.trim().length > 0 ? options.seed.trim() : "starcell-solo-seed-1";
  let activeAgentSeed: string | undefined = generateIndependentAgentSeed();

  const province = effectiveRuleset.tier === "province";
  const compiled = compileRuleset(effectiveRuleset);
  const live = province
    ? (() => {
        const kernel = composeProvinceKernel({ campaign, ruleset: compiled });
        const initial = createProvinceInitialState({
          campaign,
          scenarioId: validScenarioId,
          seed: /^(?:[0-9a-f]{32}|[0-9a-f]{64})$/i.test(effectiveSeed)
            ? effectiveSeed
            : sha256Hex(effectiveSeed),
          rulesetConfig: effectiveRuleset,
        });
        const host = new LocalGameHost(initial, { kernel, humanRole, sessionMode: "solo" });
        const catalog = host.getRoleView(humanRole).catalog;
        const boot = host.bootstrap();
        if (!boot.ok) throw new Error(boot.message);
        const identity = {
          id: campaign.manifest.id,
          version: campaign.manifest.version,
          fingerprint: initial.campaignFingerprint!,
        };
        const storageClient: SessionStorageClient = {
          async exportSave() {
            const encoded = host.exportScv3Save({
              header: {
                slotId: "export",
                generation: 0,
                campaignId: identity.id,
                campaignVersion: identity.version,
                campaignFingerprint: identity.fingerprint,
                scenarioId: validScenarioId,
                publicationId: generateIndependentAgentSeed(),
              },
              viewerRole: humanRole,
            });
            return { formatVersion: 1, encoded, checksum: sha256Hex(encoded) };
          },
          async importSave(blob) {
            if (blob.encoded.startsWith("scv3:")) {
              const issue = inspectSaveCompatibility(blob.encoded, identity);
              if (issue) throw new Error(issue);
              host.importScv3Save(blob.encoded);
            } else host.importSave(blob);
          },
        };
        return {
          host,
          kernel,
          catalog,
          queries: createRulesQuerySet(kernel.profiles),
          storageClient,
          insurgentClient: host.createSeatClient("insurgent"),
          hegemonyClient: host.createSeatClient("hegemony"),
        };
      })()
    : createStarSystemSession(campaign, validScenarioId, effectiveSeed, {
        rulesetConfig: effectiveRuleset,
        sessionMode: "solo",
        humanRole,
      });

  const humanClient: SeatClient<Role> = humanRole === "insurgent" ? live.insurgentClient : live.hegemonyClient;
  const aiClient: SeatClient<Role> = aiRole === "insurgent" ? live.insurgentClient : live.hegemonyClient;

  const scheduler = {
    schedule: (cb: () => void, ms: number) => setTimeout(cb, ms),
    cancel: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const publication = createHumanSeatPublicationAdapter({
    client: humanClient,
    session: live.host.createPlayerSession(humanRole),
    scheduler,
    now: () => performance.now(),
    validate: (view, prompt, action, catalog) =>
      live.kernel.intents.validateIntent(view, prompt, action, catalog).valid,
  });
  const aiSession = live.host.createPlayerSession(aiRole);
  const publicRules = { rulesHash: compiled.fingerprint, ruleset: effectiveRuleset, catalog: live.catalog };
  const profile = resolveProvinceAiProfileConfig(aiDifficulty, aiPersonality);
  let worker: Worker | undefined;
  let serial = 0;
  let nextSeq = 0;
  type Snapshot = Extract<WorkerAiResponse, { type: "snapshot" }>;
  let memory: Snapshot | undefined;
  let rejectPending: ((reason: Error) => void) | undefined;
  function reset() {
    rejectPending?.(new Error("Worker closed"));
    rejectPending = undefined;
    worker?.terminate();
    worker = undefined;
  }
  function request(message: WorkerAiRequest): Promise<WorkerAiResponse> {
    return new Promise((resolve, reject) => {
      const current = worker!;
      rejectPending = reject;
      current.onerror = current.onmessageerror = () => reject(new Error("Worker unavailable"));
      current.onmessage = ({ data }: MessageEvent<WorkerAiResponse>) => {
        if (data.requestId !== message.requestId) return;
        rejectPending = undefined;
        if (data.type === "error") reject(new Error("Worker decision unavailable"));
        else resolve(data);
      };
      current.postMessage(message);
    });
  }
  function candidates() {
    const observed = live.host.getObservedStateV2(aiRole);
    const prompt = live.host.getWireDecisionRequest(aiRole);
    if (!prompt) throw new Error("No opponent decision");
    const { promptOrdinal, kind, context, deadlinePhase } = prompt;
    const space = buildLegalActionSpace(observed, publicRules, { kind, context });
    // Mixed terrain and orbital units need multiple destinations. Validate
    // each prefix with the same public rules before offering the whole batch.
    if (
      kind === "province.deployReinforcements" &&
      observed.phase === "setup_purchase_deploy" &&
      observed.setupPool?.length
    ) {
      const role = observed.viewerRole;
      const partial = buildLegalActionSpace(observed, publicRules, {
        kind,
        context: {
          role,
          isFixedStartingBatch: context["isFixedStartingBatch"] === true,
        },
      });
      const sites = observed.planets.flatMap((p) => [
        { kind: "orbit", planetId: p.id },
        ...p.environs.map((e) => ({ kind: "environ", environId: e.id })),
      ]);
      const placements: { unitIds: string[]; destination: (typeof sites)[number] }[] = [];
      const action: import("../../core/actions.js").ActionPayload = {
        type: kind,
        data: { role, deploymentKind: "staged_purchase", placements },
      };
      for (const unit of observed.setupPool) {
        const index = sites.findIndex((destination) => {
          placements.push({ unitIds: [unit.id], destination });
          if (partial.contains(action)) return true;
          placements.pop();
          return false;
        });
        if (index < 0) throw new Error("No legal starting placement");
        sites.push(...sites.splice(index, 1));
      }
      if (space.contains(action))
        return { observed, promptOrdinal, kind, context, deadlinePhase, candidateActions: [action] };
    }
    const candidateActions = space.enumerate(256);
    return { observed, promptOrdinal, kind, context, deadlinePhase, candidateActions };
  }
  function choose(action: { type: string; data?: Readonly<Record<string, unknown>> }): GameAction {
    return { kind: action.type as GameAction["kind"], payload: action.data ?? {} };
  }
  const provincePort: AiWorkerPort = {
    reset,
    dispose: reset,
    async fallback() {
      console.warn("[starcell] Province AI worker fallback invoked");
      const { candidateActions, ...input } = candidates();
      if (!candidateActions.length) throw new Error("No legal opponent action");
      const seed = activeAgentSeed!;
      const agent = createProvinceAiAgent({
        role: aiRole,
        agentSeed: seed,
        personality: aiPersonality,
        difficulty: aiDifficulty,
        maxEnumerateCandidates: 16,
      });
      const budget = { ...profile.budget, maxSearchWorlds: 0, maxSimSteps: 0, beamWidth: 1 };
      agent.init(
        publicRules,
        {
          role: aiRole,
          campaignId: campaign.manifest.id,
          scenarioId: validScenarioId,
          initialObserved: input.observed,
        },
        { ...profile, budget },
      );
      const decision = await agent.decide(
        { ...input, legalActions: createCandidateLegalActionSpace(candidateActions.slice(0, 16)) },
        createDecisionContext(seed, input.observed.obsSeq, input.promptOrdinal, budget),
      );
      memory = {
        type: "snapshot",
        requestId: "fallback",
        snapshot: agent.snapshot(),
        provinceBeliefContinuation: agent.getProvinceBeliefTracker().serializeContinuation(),
      };
      return choose(decision.action);
    },
    async decide() {
      const input = candidates();
      if (!worker) {
        worker = new AiWorker({ name: "province-opponent" });
        await request({
          type: "init",
          requestId: String(++serial),
          agentKind: "province_heuristic_v2",
          agentSeed: activeAgentSeed!,
          publicRules,
          profile,
          personality: aiPersonality,
          roleSetup: {
            role: aiRole,
            campaignId: campaign.manifest.id,
            scenarioId: validScenarioId,
            initialObserved: input.observed,
          },
        });
        if (memory)
          await request({
            type: "restore",
            requestId: String(++serial),
            snapshot: memory.snapshot,
            provinceBeliefContinuation: memory.provinceBeliefContinuation,
            tail: await aiSession.getObservationBatch(memory.snapshot.obsSeq + 1),
            tailDecisions: [],
          });
        nextSeq = input.observed.obsSeq + 1;
      }
      if (nextSeq <= input.observed.obsSeq) {
        await request({
          type: "observe",
          requestId: String(++serial),
          batch: await aiSession.getObservationBatch(nextSeq),
        });
        nextSeq = input.observed.obsSeq + 1;
      }
      const response = await request({ type: "decide", requestId: String(++serial), ...input });
      if (response.type !== "decision") throw new Error("Missing decision");
      const snapshot = await request({ type: "snapshot", requestId: String(++serial) });
      if (snapshot.type === "snapshot") memory = snapshot;
      return choose(response.result.action);
    },
  };
  const workerPort = options.workerPort ?? (province && !options.aiAgentFactory ? provincePort : undefined);
  const aiAgent: SoloAiAgentLike =
    options.aiAgentFactory !== undefined
      ? options.aiAgentFactory({
          id: `heuristic_${aiRole}`,
          role: aiRole,
          seed: activeAgentSeed,
        })
      : province
        ? {
            id: "province_" + aiRole,
            role: aiRole,
            selectDecision: () => choose(candidates().candidateActions[0]!),
            exportState: () =>
              memory
                ? {
                    snapshot: memory.snapshot,
                    belief: memory.provinceBeliefContinuation
                      ? Array.from(memory.provinceBeliefContinuation)
                      : null,
                  }
                : {},
            importState: (value) => {
              const state = value as { snapshot?: Snapshot["snapshot"]; belief?: number[] };
              memory = state.snapshot
                ? {
                    type: "snapshot",
                    requestId: "restored",
                    snapshot: state.snapshot,
                    provinceBeliefContinuation: state.belief ? Uint8Array.from(state.belief) : null,
                  }
                : undefined;
            },
          }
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
    scheduler,
    publication: publication.barrier,
    ...(workerPort && { workerPort, segmentMs: 900 }),
    reservedFallbackBudgetMs: options.reservedFallbackBudgetMs ?? 60,
    ...(options.stepDelayMs !== undefined ? { baseStepDelayMs: options.stepDelayMs } : {}),
  });

  const onAfterImport = () => {
    publication.reset();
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
    publication.barrier,
  );

  const localPersistence = createTrustedLocalPersistence({
    hostStorage: live.storageClient,
    publication: publication.barrier,
    releasedMetadata(meta) {
      const { observed, catalog } = live.host.getRoleView(humanRole);
      return {
        ...meta,
        campaignId: catalog.manifest.id,
        scenarioId: catalog.scenarioId,
        scenarioName: catalog.scenarioName,
        role: humanRole,
        turn: observed.turn,
        turnLimit: catalog.turnLimit,
        savedAtIso: new Date().toISOString(),
      };
    },
    aiAgent,
    agentSeed: agentSeedBridge,
    agentContinuationBridge,
    getDefaultStorage: () =>
      typeof window !== "undefined" && window.localStorage !== undefined ? window.localStorage : null,
    onAfterImport,
  });

  aiDriver.scheduleAiStep();

  aiDriver.onStatusChange(publication.updateStatus);
  const concede = async (): Promise<boolean> => {
    const res = await publication.playerSession.concede();
    return res.ok;
  };

  return {
    client: publication.client,
    playerSession: publication.playerSession,
    cancelQueuedSaves: publication.barrier.cancelQueuedSaves,
    storage: wrappedStorage,
    localPersistence,
    mode: "live",
    modeLabel: `Live Solo vs. AI (${aiRole === "hegemony" ? "Hegemony" : "Insurgent"} · ${aiDifficulty})`,
    aiDifficulty,
    aiPersonality,
    legalFor: (view, prompt, catalog) => live.kernel.intents.legalFor(view, prompt, catalog),
    queries: live.queries,
    concede,
    onAiStatusChange: publication.onAiStatusChange,
    retryAiTurn: aiDriver.retryAiTurn,
    dispose: () => {
      aiDriver.dispose();
      publication.dispose();
    },
  };
}

/**
 * Default SeatClientFactory: Live Solo vs. AI by default, or Fixture Preview when
 * `options.mode === "fixtures"`.
 */
export const defaultSeatClientFactory: SeatClientFactory = (options) =>
  options.mode === "fixtures" ? createFixtureSeatSession(options) : createLiveSoloSeatSession(options);

function buildStaticMetadata(): AppStaticMetadata {
  const variantCatalog: readonly UiVariantMeta[] = VARIANT_CATALOG_LIST.map((v) => ({
    id: v.id,
    flag: v.flag,
    applicableTiers: v.applicableTiers,
    profiles: v.profiles,
    dependencies: v.dependencies,
    conflicts: v.conflicts,
    supersededBy: v.supersededBy,
    summary:
      v.flag === "alternateControlConversion"
        ? "Rebelling planets convert only when Insurgent military alone is present (defense base status ignored)"
        : v.summary,
  }));
  return {
    variantCatalog,
    referenceTables: getStarSystemReferenceTables(),
    referenceTablesByTier: Object.fromEntries(
      (BUNDLED_CAMPAIGN_PACK as CampaignPack).scenarios.map((scenario) => {
        const catalog = buildPublicCatalog(BUNDLED_CAMPAIGN_PACK, scenario.id, scenario.ruleset);
        const tier = scenario.ruleset.tier;
        return [tier, getReferenceTables(tier, catalog.ruleset.tableOverrides)];
      }),
    ),
  };
}

export function mountStarcellApp(container: HTMLElement, options: MountStarcellAppOptions = {}): void {
  configureSaveCampaign({
    id: BUNDLED_CAMPAIGN_PACK.manifest.id,
    version: BUNDLED_CAMPAIGN_PACK.manifest.version,
    fingerprint: computeCanonicalFingerprint(BUNDLED_CAMPAIGN_PACK),
  });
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
