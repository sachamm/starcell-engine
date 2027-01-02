import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AggressiveRandomAgentV2,
  createCandidateLegalActionSpace,
  createDecisionContext,
  createObserveContext,
  ProvinceHeuristicAgentV2,
  RandomLegalAgent,
  resolveProvinceAiProfileConfig,
  UniformRandomAgentV2,
} from "../engine/ai/index.js";
import type {
  CampaignPack,
  GalacticEventDef,
  PlanetDef,
  ScenarioDef,
  StatKey,
} from "../engine/core/campaign.js";
import { canonicalStringify, compareOrdinal } from "../engine/core/canonical.js";
import type { SeatClient } from "../engine/core/client.js";
import type { HqMode, RulesTier, RulesetConfig } from "../engine/core/config.js";
import { ALL_DECISION_KINDS } from "../engine/core/decisions.js";
import { LocalGameHost } from "../engine/core/host.js";
import type {
  EntityId,
  EnvironId,
  OperativeId,
  PlanetId,
  Role,
  SystemId,
  UnitId,
  UnitTemplateId,
} from "../engine/core/ids.js";
import { checkStateInvariants } from "../engine/core/invariants.js";
import type { ObservedStateV2 } from "../engine/core/observation.js";
import type { GameState } from "../engine/core/state.js";
import { createRng, nextInt, type SeededRngState } from "../engine/core/rng.js";
import { loadCampaignPackFromDir } from "../engine/loader/node.js";
import { compileRuleset, computeCanonicalFingerprint } from "../engine/rules/compile.js";
import {
  advanceGalacticSubPhase,
  applyGalacticAction,
  buildGalacticPrompt,
  clearPhaseDisabledOperatives,
  collectGalacticEventChoicesPerSeat,
  ALTERNATE_CONCEALED_CHOICE_ID,
  CONCEALED_CHOICE_ID,
  enforceGalacticCampRemovalForPlanets,
  expireGalacticOperativeStatModifiers,
  finishInsurgentPlayerTurn,
  finishResourceAdministrationStage,
  getScheduledTaxSlotForTurn,
  isPlanetHqEligible,
  isProvincialCapitalLost,
  makeGalacticStageEventKey,
  normalizeGalacticTargetPhase,
  placeGalacticWithheldUnits,
  resolveGalacticEventStage,
  runHegemonyCheckpoint,
  selectFixedBaselineHq,
  skipUnavailableTaxation,
  validateGalacticAction,
  type GalacticAction,
  type GalacticEnvironState,
  type AssignmentEventAnswer,
  type GalacticEventChoiceOptions,
  type GalacticOperativeState,
  type GalacticPlanetState,
  type GalacticPossessionState,
  type GalacticProvinceState,
  type GalacticRelocationTransport,
  type GalacticStage,
  type GalacticState,
  type GalacticSystemState,
  type GalacticUnitTemplate,
  type SeatRedactedGalacticEventPrompt,
} from "../engine/rules/galactic/index.js";
import type { PublicRules } from "../engine/rules/forward-model/types.js";
import { buildLegalActionSpace, type ActivePromptHint } from "../engine/rules/forward-model/legal-space.js";
import { provinceEconomyContext, setupHqSites } from "../engine/rules/province/economy.js";
import { composeProvinceKernel } from "../engine/rules/province/kernel.js";
import { createProvinceInitialState } from "../engine/rules/province/session.js";
import { type TaxRateChoice } from "../engine/rules/queries/index.js";
import { classifyMilitaryPresence, lookupPlanetControlCell } from "../engine/rules/tables/planet-control.js";
import { createStarSystemGameState } from "../engine/rules/setup.js";
import { buildPublicCatalog, createStarSystemKernel } from "../engine/rules/star-system.js";

export interface TierSmokeReport {
  readonly campaignId: string;
  readonly scenarioId: string;
  readonly tier: RulesTier;
  readonly hqMode: HqMode;
  readonly seedsRun: number;
  readonly faults: number;
  readonly infiniteLoops: number;
  readonly invariantViolations: number;
  readonly replayMismatches: number;
  readonly replayParityPercent: number;
  readonly minTurns: number;
  readonly maxTurns: number;
  readonly avgTurns: number;
  readonly outcomesByWinner: Readonly<Record<string, number>>;
  readonly sampleHashes: readonly { readonly seed: number; readonly hash: string; readonly turns: number }[];
  readonly errors: readonly string[];
}

function deterministicShuffle<T>(
  items: readonly T[],
  rng: SeededRngState,
): { readonly items: readonly T[]; readonly rng: SeededRngState } {
  const arr = [...items];
  let curRng = rng;
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const draw = nextInt(curRng, 0, i, "deck");
    curRng = draw.next;
    const j = draw.value;
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return { items: arr, rng: curRng };
}

function resolveScenarioSystems(campaign: CampaignPack, scenario: ScenarioDef) {
  const activeSysIds = new Set(scenario.activeSystemIds);
  const activeProvIds = new Set(scenario.activeProvinceIds ?? []);
  return campaign.galaxy.systems.filter(
    (sys) =>
      activeSysIds.has(sys.id) ||
      (activeProvIds.size > 0 && sys.provinceId !== undefined && activeProvIds.has(sys.provinceId)),
  );
}

// ============================================================================
// Tier 1 Star System Smoke Runner
// ============================================================================

async function runStarSystemSingleSeed(
  campaign: CampaignPack,
  scenario: ScenarioDef,
  seed: number,
): Promise<{
  readonly turns: number;
  readonly steps: number;
  readonly winner: Role | "none";
  readonly reason: string;
  readonly hash: string;
  readonly infiniteLoop: boolean;
  readonly invariantViolations: readonly string[];
}> {
  const initialState = createStarSystemGameState({
    campaign,
    scenarioId: scenario.id,
    seed,
    rulesetConfig: scenario.ruleset,
  });
  const kernel = createStarSystemKernel(campaign, scenario.ruleset);
  const catalog = buildPublicCatalog(campaign, scenario.id, scenario.ruleset);
  const host = new LocalGameHost(initialState, {
    kernel,
    catalog,
    sessionMode: "solo",
    humanRole: "insurgent",
  });
  const boot = host.bootstrap();
  if (!boot.ok) {
    throw new Error(`Star system bootstrap failed (${boot.code}): ${boot.message}`);
  }
  const insAgent = new RandomLegalAgent({ role: "insurgent", policy: "uniform", seed: `${seed}:ins` });
  const hegAgent = new RandomLegalAgent({ role: "hegemony", policy: "uniform", seed: `${seed}:heg` });
  const clients: Record<Role, SeatClient<Role>> = {
    insurgent: host.createSeatClient("insurgent") as SeatClient<Role>,
    hegemony: host.createSeatClient("hegemony") as SeatClient<Role>,
  };

  const maxSteps = 2000;
  let steps = 0;
  let infiniteLoop = false;
  const invariantViolations: string[] = [];
  const actionTrace: string[] = [];

  while (steps < maxSteps) {
    const state = host.getStateSnapshot();
    if (state.phase === "game_over" || (state.board?.outcome !== null && state.board?.outcome !== undefined)) {
      break;
    }
    const inv = checkStateInvariants(state);
    if (!inv.ok) {
      for (const v of inv.violations) {
        invariantViolations.push(`${v.code}: ${v.message}`);
      }
      break;
    }
    const win = state.activeDecisionWindow;
    if (win === null || win === undefined) {
      infiniteLoop = true;
      break;
    }
    const roles: Role[] = win.mode === "single" ? [win.prompt.role] : win.prompts.map((p) => p.role);
    let submittedThisIter = false;
    for (const role of roles) {
      const rv = await clients[role].getView();
      const visiblePrompt = rv.observed.visiblePrompts?.[0];
      if (visiblePrompt === undefined) continue;
      const legal = kernel.intents.legalFor(rv.observed, visiblePrompt, rv.catalog);
      const agent = role === "insurgent" ? insAgent : hegAgent;
      const action = agent.selectDecision({
        observed: rv.observed,
        prompt: visiblePrompt,
        legal,
        catalog: rv.catalog,
      });
      const res = await clients[role].submit({
        expectedView: rv.view,
        promptId: visiblePrompt.promptId,
        action,
      });
      if (!res.ok) {
        throw new Error(`Star system submit failed (${res.code}): ${res.message}`);
      }
      if ("awaitingPeer" in res) throw new Error("Expected a resolved local submission.");
      actionTrace.push(JSON.stringify({ role, kind: action.kind, payload: action.payload }));
      steps += 1;
      submittedThisIter = true;
    }
    if (!submittedThisIter) {
      infiniteLoop = true;
      break;
    }
  }
  if (steps >= maxSteps) {
    infiniteLoop = true;
  }

  const finalState = host.getStateSnapshot();
  const finalInv = checkStateInvariants(finalState);
  if (!finalInv.ok) {
    for (const v of finalInv.violations) {
      invariantViolations.push(`${v.code}: ${v.message}`);
    }
  }
  const winner = finalState.board?.outcome?.winner ?? "none";
  const reason = finalState.board?.outcome?.reason ?? "turn_limit";
  const hash = computeCanonicalFingerprint({
    turn: finalState.turn,
    phase: finalState.phase,
    winner,
    board: finalState.board,
    rng: finalState.rng,
    steps,
    actionTrace,
  });

  return {
    turns: finalState.turn,
    steps,
    winner,
    reason,
    hash,
    infiniteLoop,
    invariantViolations,
  };
}

// ============================================================================
// Tier 2 Province Smoke Runner
// ============================================================================

const provinceProfiles: readonly Partial<RulesetConfig>[] = [
  { hqMode: "relocatable_extension", variantProfile: "standard" },
  { hqMode: "fixed_baseline", variantProfile: "standard" },
  { hqMode: "relocatable_extension", variantProfile: "optional_balance" },
  { hqMode: "relocatable_extension", variantProfile: "extended_overhaul" },
];

// Keep the soak bounded. Agents choose from public legal candidates, with stationary
// forces, scheduled reinforcements and at most one HQ sweep per Insurgent turn.
function provinceSmokeActions(
  observed: ObservedStateV2,
  publicRules: PublicRules,
  { kind, context }: ActivePromptHint,
  lastSweepTurn: number,
  designatedPlanets: readonly PlanetId[],
) {
  const { catalog } = publicRules;
  const legalActions = buildLegalActionSpace(observed, publicRules, { kind, context });
  if (kind === "province.deployReinforcements" && observed.phase === "setup_purchase_deploy") {
    // A single destination cannot accommodate mixed terrain and orbital starting forces.
    const role = observed.viewerRole;
    const controlled = observed.planets.filter(p => p.controlState === role + "_controlled" ||
      (role === "insurgent" && p.controlState === "rebellion")).map(p => p.id);
    const planets = controlled.length ? controlled : designatedPlanets;
    const sites = catalog.systems.flatMap(system => system.planets.filter(p => planets.includes(p.id)));
    // Leave designated Insurgent deployment planets open where other sites are available.
    const preferred = role === "hegemony" ? sites.filter(p => !designatedPlanets.includes(p.id)) : sites;
    const groups = [preferred, sites.filter(p => !preferred.includes(p))].map(group => group.flatMap(p => [
      { kind: "orbit", planetId: p.id },
      ...p.environs.map(e => ({ kind: "environ", environId: e.id, terrain: e.environType })),
    ]));
    const partial = buildLegalActionSpace(observed, publicRules, {
      kind,
      context: { role, ...(context["isFixedStartingBatch"] === true ? { isFixedStartingBatch: true } : {}) },
    });
    const placements: { unitIds: string[]; destination: Record<string, string> }[] = [];
    const deployment = () => ({ type: kind, data: { role, deploymentKind: "staged_purchase", placements } });
    for (const unit of observed.setupPool ?? []) {
      const affinity = unit.environAffinity ?? Object.keys(catalog.startingForceAffinitiesByRole?.[role][unit.templateId] ?? {})[0];
      const placed = groups.some(destinations => destinations.some((site, index) => {
        if ("terrain" in site && affinity && site.terrain !== affinity) return false;
        const destination = "terrain" in site ? { kind: site.kind, environId: site.environId } : site;
        placements.push({ unitIds: [unit.id], destination });
        if (partial.contains(deployment())) {
          // Spread starting forces across sites before stacking more units.
          destinations.splice(index, 1);
          destinations.push(site);
          return true;
        }
        placements.pop();
        return false;
      }));
      if (!placed) throw new Error(`Cannot deploy ${unit.templateId} during setup`);
    }
    if (!legalActions.contains(deployment())) throw new Error("No complete legal setup deployment");
    return createCandidateLegalActionSpace([deployment()]);
  }
  if (kind === "province.deployReinforcements" && !observed.phase.startsWith("setup")) {
    const scheduled = legalActions.enumerate(256).filter(a => a.data?.["deploymentKind"] === "scheduled_reinforcement");
    const orbital = scheduled.filter(a => {
      const placements = a.data?.["placements"];
      return Array.isArray(placements) && placements.every(p => p.destination.kind === "orbit");
    });
    if (scheduled.length) return createCandidateLegalActionSpace(orbital.length ? orbital : scheduled);
  }
  const pass = { type: kind, data: { pass: true } };
  if (kind === "missions.assign") {
    // Keep the assignment tree small by sending one operative on one mission.
    const candidates = legalActions.enumerate(64).flatMap(action => {
      const assignments = action.data?.["assignments"];
      if (!Array.isArray(assignments) || assignments.length !== 1) return [];
      const [assignment] = assignments;
      const memberIds = assignment.memberIds.slice(0, 1);
      const candidate = { type: kind, data: { assignments: [{ ...assignment, memberIds }] } };
      return legalActions.contains(candidate) ? [candidate] : [];
    });
    if (candidates.length) return createCandidateLegalActionSpace([...(legalActions.contains(pass) ? [pass] : []), ...candidates]);
  }
  const stationary = kind.startsWith("space.") || kind === "ops.move" ||
    kind === "landing.surfaceMove" || kind === "reaction.move";
  const optionalPurchase = kind === "province.purchaseUnits" &&
    (observed.phase !== "setup_purchase_deploy" || observed.viewerRole === "insurgent");
  const swept = kind === "hq.sweep" && lastSweepTurn === observed.turn;
  if ((stationary || optionalPurchase || swept || kind === "province.upgradePdb") && legalActions.contains(pass)) {
    return createCandidateLegalActionSpace([pass]);
  }
  return legalActions;
}

function continuation(state: GameState): string {
  return computeCanonicalFingerprint({
    frames: state.frameStack ?? [],
    window: state.activeDecisionWindow ?? null,
    pending: state.pendingDecisions,
  });
}

function provinceResult(state: GameState, host: LocalGameHost) {
  const outcome = state.board!.outcome;
  return {
    turns: outcome?.turn ?? state.turn,
    winner: outcome?.winner ?? "none" as const,
    reason: outcome?.reason ?? "incomplete",
    hash: host.getStateHash(),
  };
}

export async function runProvinceSingleSeed(
  campaign: CampaignPack,
  scenario: ScenarioDef,
  seed: number,
  options?: {
    readonly rulesetOverride?: Partial<RulesetConfig>;
    readonly agentProfile?: "heuristic" | "uniform" | "aggressive";
  },
) {
  const compiled = compileRuleset({ ...scenario.ruleset, ...options?.rulesetOverride });
  const ruleset = compiled.config;
  const context = { campaign, ruleset: compiled };

  function freshHost() {
    const initial = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed, rulesetConfig: ruleset });
    if (compiled.hqMode !== "disabled" && !setupHqSites(initial.board, provinceEconomyContext(context, scenario.id)).length) {
      throw new Error("Province setup has no legally eligible HQ sites.");
    }
    const host = new LocalGameHost(initial, { kernel: composeProvinceKernel(context) });
    const boot = host.bootstrap();
    if (!boot.ok) throw new Error(`Province bootstrap failed (${boot.code}): ${boot.message}`);
    return host;
  }

  const host = freshHost();
  const catalog = { ...host.getRoleView("insurgent").catalog, ...buildPublicCatalog(campaign, scenario.id, ruleset) };
  const publicRules = { catalog, ruleset, rulesHash: compiled.fingerprint };
  const profile = resolveProvinceAiProfileConfig("standard", "balanced");
  const seats = (["insurgent", "hegemony"] as const).map(role => {
    const session = host.createPlayerSession(role);
    const agentSeed = `${seed}:${role}`;
    const agent = options?.agentProfile === "uniform" ? new UniformRandomAgentV2({ role })
      : options?.agentProfile === "aggressive" ? new AggressiveRandomAgentV2({ role })
      : new ProvinceHeuristicAgentV2({ role, agentSeed });
    const initialObserved = host.getObservedStateV2(role);
    agent.init(publicRules, { role, campaignId: campaign.manifest.id, scenarioId: scenario.id, initialObserved }, profile);
    return { session, agent, agentSeed, lastSweepTurn: 0, nextSeq: initialObserved.obsSeq + 1 };
  });
  const invariantViolations: string[] = [];
  function checkedSnapshot(source: LocalGameHost) {
    const state = source.getStateSnapshot();
    const inv = checkStateInvariants(state);
    if (!inv.ok) {
      for (const v of inv.violations) invariantViolations.push(`Revision ${state.revision} ${v.code}: ${v.message}`);
    }
    return state;
  }

  const actionLog: string[] = [];
  let state = checkedSnapshot(host);
  const continuations = [continuation(state)];
  const maxSteps = 1000 * (scenario.turnLimit + 1);
  while (!state.board!.outcome && actionLog.length < maxSteps) {
    const { gameTurn, turnSlot, activeRole } = state.board!.province!.clock;
    let committed = false;
    for (const seat of seats) {
      const { session, agent, agentSeed } = seat;
      const prompt = await session.getActiveDecision();
      if (!prompt) continue;
      const observed = await session.getSnapshot();
      if (seat.nextSeq <= observed.obsSeq) {
        const batch = await session.getObservationBatch(seat.nextSeq);
        agent.observe(batch, createObserveContext(agentSeed, profile.budget.maxBeliefParticles));
        seat.nextSeq = batch.toSeq + 1;
      }
      const { promptOrdinal, kind, context, deadlinePhase } = prompt;
      const legalActions = provinceSmokeActions(
        observed, publicRules, { kind, context }, seat.lastSweepTurn, scenario.startingInsurgentDeploymentPlanetIds ?? [],
      );
      const { action } = await agent.decide(
        { promptOrdinal, kind, context, deadlinePhase, legalActions, observed },
        createDecisionContext(agentSeed, observed.obsSeq, promptOrdinal, profile.budget),
      );
      const selected = ALL_DECISION_KINDS.find(k => k === action.type);
      if (!selected) throw new Error(`Unknown Province decision ${action.type}`);
      const payload: Readonly<Record<string, unknown>> = selected === "missions.drawOrStop" || selected === "missions.bankOrContinue"
        ? { decision: action.data?.["decision"] } : action.data ?? {};
      const result = await session.submitDecision({
        decisionToken: prompt.decisionToken, action: { kind: selected, payload },
      });
      if (!result.ok) throw new Error(`Revision ${state.revision} ${selected}: ${result.code} ${result.message}`);
      if ("awaitingPeer" in result) throw new Error("Expected a resolved local submission.");
      if (selected === "hq.sweep") seat.lastSweepTurn = observed.turn;
      const target = selected === "hq.sweep" && !payload["pass"] && typeof payload["environId"] === "string"
        ? ":" + payload["environId"] : "";
      actionLog.push(`turn${gameTurn}:${activeRole}:slot${turnSlot}:${selected}${target}`);
      state = checkedSnapshot(host);
      continuations.push(continuation(state));
      committed = true;
      break;
    }
    if (!committed) throw new Error(`No Province decision at revision ${state.revision}`);
  }

  const live = provinceResult(state, host);
  const replay = host.exportFullGenesisReplay();
  function verifyReplay(): string | undefined {
    const restored = freshHost();
    function compareStep(revision: number) {
      const snapshot = checkedSnapshot(restored);
      // The host includes barrier commitments and the event prefix digest in its V3 hash.
      if (snapshot.revision !== revision || restored.getStateHash() !== replay.stateHashesByRevision?.[revision]) {
        throw new Error(`Revision or state hash mismatch at revision ${revision}`);
      }
      if (continuation(snapshot) !== continuations[revision]) {
        throw new Error(`Continuation mismatch at revision ${revision}`);
      }
      return snapshot;
    }
    let snapshot = compareStep(0);
    for (const record of replay.actions) {
      const step = restored.replayRecordedAction(record);
      if (!step.ok) return `Replay failed at revision ${record.revision}: ${step.error}`;
      snapshot = compareStep(record.revision);
    }
    if (!state.board!.outcome || canonicalStringify(provinceResult(snapshot, restored)) !== canonicalStringify(live)) {
      return "Terminal outcome or hash mismatch";
    }
    return undefined;
  }
  let replayMismatchDetail;
  try {
    replayMismatchDetail = verifyReplay();
  } catch (error) {
    replayMismatchDetail = error instanceof Error ? error.message : String(error);
  }
  return {
    ...live, steps: actionLog.length, infiniteLoop: !state.board!.outcome, invariantViolations,
    actionLog: actionLog as readonly string[], replayMatched: replayMismatchDetail === undefined,
    ...(replayMismatchDetail !== undefined && { replayMismatchDetail }),
  };
}

// ============================================================================
// Tier 3 Galactic Smoke Runner
// ============================================================================

export function buildInitialGalacticStateFromCampaign(
  campaign: CampaignPack,
  scenario: ScenarioDef,
  seed: number,
): GalacticState {
  const compiled = compileRuleset(scenario.ruleset);
  const activeSystems = resolveScenarioSystems(campaign, scenario);

  const provinces: Record<EntityId, GalacticProvinceState> = {};
  const systems: Record<SystemId, GalacticSystemState> = {};
  const planets: Record<PlanetId, GalacticPlanetState> = {};
  const environs: Record<EnvironId, GalacticEnvironState> = {};

  const campaignProvinces = campaign.galaxy.provinces ?? [];
  const provinceMap = new Map(campaignProvinces.map((p) => [p.id, p]));
  const homeworldPlanetIds = new Set<PlanetId>();
  for (const pids of Object.values(campaign.galaxy.populationHomeworlds ?? {})) {
    for (const pid of pids) {
      homeworldPlanetIds.add(pid);
    }
  }

  const systemIdsByProvince = new Map<EntityId, SystemId[]>();
  for (const sys of activeSystems) {
    const provId = sys.provinceId ?? "prov_default";
    const list = systemIdsByProvince.get(provId) ?? [];
    list.push(sys.id);
    systemIdsByProvince.set(provId, list);
  }

  const sortedProvIds = [...systemIdsByProvince.keys()].sort(compareOrdinal);
  for (let i = 0; i < sortedProvIds.length; i += 1) {
    const provId = sortedProvIds[i]!;
    const pDef = provinceMap.get(provId);
    const sysIds = systemIdsByProvince.get(provId) ?? [];
    let capitalPlanetId: PlanetId = pDef?.capitalPlanetId ?? "";
    if (capitalPlanetId.length === 0) {
      for (const sid of sysIds) {
        const sDef = activeSystems.find((s) => s.id === sid);
        const cap = sDef?.planets.find((p) => p.isProvincialCapital) ?? sDef?.planets[0];
        if (cap !== undefined) {
          capitalPlanetId = cap.id;
          break;
        }
      }
    }
    provinces[provId] = {
      id: provId,
      name: pDef?.name ?? provId,
      capitalPlanetId,
      taxScheduleSlot: pDef?.taxScheduleSlot ?? (i % 5) + 1,
      adjacentProvinceIds: pDef?.adjacentProvinceIds ?? [],
      capitalLost: false,
      lastTaxedTurn: null,
    };
  }

  const isLate = scenario.setupMode === "late_uprising";
  const allPlanetDefs: { readonly def: PlanetDef; readonly sysId: SystemId; readonly provId: EntityId }[] = [];

  for (const sys of activeSystems) {
    const provId = sys.provinceId ?? "prov_default";
    systems[sys.id] = {
      id: sys.id,
      provinceId: provId,
      hqForbidden: sys.hqForbidden === true,
      planetIds: sys.planets.map((p) => p.id),
    };
    for (const p of sys.planets) {
      allPlanetDefs.push({ def: p, sysId: sys.id, provId });
      const override = scenario.planetOverrides?.[p.id];
      const baseLoyalty = override?.loyalty ?? (isLate ? p.lateStart : p.earlyStart);
      const baseControl =
        isLate && p.lateStartInsurgentControlled === true
          ? "insurgent_controlled"
          : "hegemony_controlled";
      const controlState = override?.controlState ?? baseControl;
      const actualController: Role | "neither" =
        controlState === "insurgent_controlled"
          ? "insurgent"
          : controlState === "hegemony_controlled"
            ? "hegemony"
            : "neither";

      const isProvCap =
        p.isProvincialCapital === true || provinces[provId]?.capitalPlanetId === p.id;
      const sovDef =
        p.sovereignId !== undefined
          ? campaign.sovereigns?.find((s) => s.id === p.sovereignId) ??
            campaign.characters.find((c) => c.id === p.sovereignId && c.sovereignConfig !== undefined)
          : undefined;
      planets[p.id] = {
        id: p.id,
        systemId: sys.id,
        provinceId: provId,
        loyalty: baseLoyalty,
        initialLoyalty: baseLoyalty,
        controlState,
        actualController,
        politicalState: "active",
        pdbLevel: override?.pdbLevel ?? p.defaultPdbLevel,
        pdbStatus: override?.pdbStatus ?? "up",
        pdbUpkeepCost: 2,
        taxValue: p.taxValue ?? 1,
        isProvincialCapital: isProvCap,
        isFirstProvinceCapital: isProvCap && provId === sortedProvIds[0],
        isCentralGovernmentSeat: p.isCentralGovernmentSeat === true,
        isStarFaringHomeworld: homeworldPlanetIds.has(p.id),
        secretEligible: p.secretEligible !== false,
        suppressedUntilTurn: null,
        environIds: p.environs.map((e) => e.id),
        ...(p.sovereignId !== undefined && sovDef?.sovereignConfig !== undefined
          ? {
              sovereign: {
                id: p.sovereignId,
                activationThreshold: sovDef.sovereignConfig.activationThreshold,
                alignmentEligibility: sovDef.sovereignConfig.alignmentEligibility,
                activated: false,
              },
            }
          : {}),
      };
      for (const env of p.environs) {
        environs[env.id] = {
          id: env.id,
          planetId: p.id,
          environType: env.environType,
          size: env.size,
          coupRating: env.coupRating,
          isHqEligible: env.isHqEligible ?? env.environType !== "urban",
          devastated: false,
          suppressed: false,
        };
      }
    }
  }

  // Unit templates & pools
  const unitTemplates: Record<UnitTemplateId, GalacticUnitTemplate> = {};
  const unitPool: Record<UnitTemplateId, number> = {};
  const hegPoolLimits =
    campaign.factions.factions.find((f) => f.role === "hegemony")?.unitPoolLimits ?? {};
  const insPoolLimits =
    campaign.factions.factions.find((f) => f.role === "insurgent")?.unitPoolLimits ?? {};

  const authoredStartingUnitCounts = new Map<UnitTemplateId, number>();
  for (const entry of [
    ...scenario.startingForces.hegemony.units,
    ...scenario.startingForces.insurgent.units,
  ]) {
    authoredStartingUnitCounts.set(
      entry.unitTemplateId,
      (authoredStartingUnitCounts.get(entry.unitTemplateId) ?? 0) + Math.max(0, entry.count),
    );
  }

  for (const u of campaign.units) {
    if (!u.availableTiers.includes("galactic")) continue;
    const recCat =
      u.recruitmentCategory ??
      (u.category === "militia" || u.category === "insurgent_garrison" ? "urban" : "wild");
    unitTemplates[u.id] = {
      id: u.id,
      role: u.role,
      category: u.category,
      recruitmentCategory: recCat,
      recruitmentSources: u.recruitmentSources ?? ["resource_track"],
      resourceCost: u.resourceCost ?? Math.max(1, u.forcePointCost),
      upkeepCost: u.upkeepCost ?? 0,
      unpaidUpkeepBehavior:
        u.unpaidUpkeepBehavior === "replace_or_remove" ? "replace_or_remove" : "remove",
      ...(u.replacementUnitId !== undefined ? { replacementUnitId: u.replacementUnitId } : {}),
      environCombat: u.environCombat,
      spaceCombat: u.spaceCombat,
      mobile: u.mobile,
      atrocityCapabilities: u.atrocityCapabilities ?? [],
    };
    const configuredLimit = u.role === "hegemony" ? hegPoolLimits[u.id] : insPoolLimits[u.id];
    const authoredCount = authoredStartingUnitCounts.get(u.id) ?? 0;
    unitPool[u.id] =
      configuredLimit !== undefined
        ? Math.max(configuredLimit, authoredCount)
        : Math.max(6, authoredCount);
  }

  // Operatives (preserve scenario active & reserve rosters; exclude unlisted characters)
  const activeOpIds = new Set<OperativeId>([
    ...scenario.startingForces.hegemony.operativeIds,
    ...scenario.startingForces.insurgent.operativeIds,
  ]);
  const reserveOpIds = new Set<OperativeId>(scenario.reserveOperativeIds ?? []);
  const operatives: Record<EntityId, GalacticOperativeState> = {};
  const defaultPlanetId = allPlanetDefs[0]?.def.id ?? null;
  const defaultEnvironId = allPlanetDefs[0]?.def.environs[0]?.id ?? null;
  let startingHegOps = 0;
  let startingInsOps = 0;
  for (const ch of [...campaign.characters].sort((a, b) => compareOrdinal(a.id, b.id))) {
    if (ch.characterClass === "sovereign") continue;
    const isActive = activeOpIds.has(ch.id);
    const isReserve = !isActive && reserveOpIds.has(ch.id);
    if (!isActive && !isReserve) continue;
    if (isActive) {
      if (ch.role === "hegemony") startingHegOps += 1;
      else startingInsOps += 1;
    }
    operatives[ch.id] = {
      id: ch.id,
      role: ch.role,
      planetId: isActive ? defaultPlanetId : null,
      environId: isActive ? defaultEnvironId : null,
      lane: isActive ? "mission_stack" : "reserve",
      detected: false,
      disabled: false,
      guardedByOperativeId: null,
      wounds: 0,
      maxEndurance: ch.endurance,
      combat: ch.combat,
      intelligence: ch.intelligence,
      leadership: ch.leadership,
      diplomacy: ch.diplomacy,
      spaceLeadership: ch.spaceLeadership ?? ch.leadership,
      navigation: ch.navigation,
      disturbedThisTurn: false,
      questioningPrisonerId: null,
      suspendedQuestioningHealingPending: false,
    };
  }

  let rng = createRng(seed);

  // Galactic Events (non-recycling shuffled draw pile)
  const galacticEventCatalog: Record<EntityId, NonNullable<CampaignPack["galacticEvents"]>[number]> = {};
  const rawEvents = campaign.galacticEvents ?? [];
  for (const ev of rawEvents) {
    galacticEventCatalog[ev.id] = ev;
  }
  const shuffledEvents = deterministicShuffle(
    rawEvents.map((e) => e.id).sort(compareOrdinal),
    rng,
  );
  rng = shuffledEvents.rng;

  // Strategic Assignments (may live at top-level events or galaxy)
  const assignmentCatalog: Record<EntityId, NonNullable<CampaignPack["strategicAssignments"]>[number]> = {};
  const sourceAssignments =
    campaign.strategicAssignments !== undefined && campaign.strategicAssignments.length > 0
      ? campaign.strategicAssignments
      : (campaign.galaxy.strategicAssignments ?? []);
  const rawAssignments = sourceAssignments.filter(
    (a) =>
      scenario.activeStrategicAssignmentIds === undefined ||
      scenario.activeStrategicAssignmentIds.includes(a.id),
  );
  for (const a of rawAssignments) {
    assignmentCatalog[a.id] = a;
  }

  // Possessions inventory (assign authored starting possessions as owned & exclude from deck)
  const activeInsurgentOps = Object.values(operatives)
    .filter((op) => op.role === "insurgent" && op.lane !== "reserve")
    .sort((a, b) => compareOrdinal(a.id, b.id));
  const startingPossessionIds = new Set<EntityId>(
    scenario.startingForces.insurgent.possessionIds ?? [],
  );
  const possessions: Record<EntityId, GalacticPossessionState> = {};
  let ownedCursor = 0;
  for (const pos of [...campaign.possessions.possessions].sort((a, b) =>
    compareOrdinal(a.id, b.id),
  )) {
    const isStartingOwned =
      startingPossessionIds.has(pos.id) && activeInsurgentOps.length > 0;
    const ownerId = isStartingOwned
      ? activeInsurgentOps[ownedCursor++ % activeInsurgentOps.length]!.id
      : null;
    possessions[pos.id] = {
      id: pos.id,
      zone: isStartingOwned ? "owned" : "deck",
      ownerOperativeId: ownerId,
    };
  }

  // Planetary Secrets
  const secretCatalog: Record<EntityId, NonNullable<CampaignPack["planetarySecrets"]>[number]> = {};
  const rawSecrets = (campaign.planetarySecrets ?? []).filter(
    (s) =>
      scenario.activeSecretIds === undefined || scenario.activeSecretIds.includes(s.id),
  );
  for (const s of rawSecrets) {
    secretCatalog[s.id] = s;
  }

  const hegCap = campaign.factions.factions.find((f) => f.role === "hegemony")?.resourceCap ?? 99;
  const insCap = campaign.factions.factions.find((f) => f.role === "insurgent")?.resourceCap ?? 199;

  const populationHomeworldPlanetIds = [...homeworldPlanetIds].filter((pid) =>
    Object.hasOwn(planets, pid),
  );

  const startStage =
    Object.keys(secretCatalog).length > 0
      ? "setup_place_secrets"
      : Object.keys(assignmentCatalog).length > 0
        ? "setup_arrange_assignments"
        : compiled.hqMode === "disabled"
          ? "setup_deploy_hegemony"
          : "setup_select_hq";

  return {
    turn: 1,
    turnLimit: Math.max(1, scenario.turnLimit),
    turnSlot: 1,
    playerTurnOrdinal: 1,
    activeRole:
      startStage === "setup_arrange_assignments" || startStage === "setup_deploy_hegemony"
        ? "hegemony"
        : "insurgent",
    setupStage: startStage,
    stage: "setup",
    subPhase: "start",
    resourceAdminSubStage: "upkeep",
    upkeepCompletedThisTurn: false,
    purchaseCompletedByRole: { hegemony: false, insurgent: false },
    pdbPostureCompletedByRole: { hegemony: false, insurgent: false },
    ruleset: scenario.ruleset,
    resourceCaps: { hegemony: hegCap, insurgent: insCap },
    resources: {
      hegemony: Math.min(hegCap, Math.max(0, scenario.startingResources?.hegemony ?? 12)),
      insurgent: Math.min(insCap, Math.max(0, scenario.startingResources?.insurgent ?? 8)),
    },
    provinces,
    systems,
    planets,
    environs,
    unitTemplates,
    unitPool,
    units: {},
    operatives,
    startingOperativeCountByRole: { hegemony: startingHegOps, insurgent: startingInsOps },
    possessions,
    galacticEvents: {
      catalog: galacticEventCatalog,
      drawPile: shuffledEvents.items,
      activeEvents: [],
      resolvedEventIds: [],
    },
    strategicAssignments: {
      catalog: assignmentCatalog,
      queueOrder: [],
      nextIndex: 0,
      activeCardId: null,
      restrictionsLifted: Object.keys(assignmentCatalog).length === 0,
      reconstructionCount: 0,
      insurgentPeekedCardId: null,
      emergencyMoveUsedThisTurn: false,
    },
    planetarySecretCatalog: secretCatalog,
    planetarySecrets: {},
    hq: {
      mode: compiled.hqMode,
      locationPlanetId: null,
      locationEnvironId: null,
      inTransitDestinationPlanetId: null,
      inTransitDestinationEnvironId: null,
      revealed: false,
      disclosedOnTurn: null,
      destroyed: false,
      intelGainCount: 0,
      excludedPlanetFacts: [],
      cooldownRemainingPlayerTurns: 0,
      resourcePurchasesPermanentlyProhibited: false,
    },
    atrocityOpportunity: {
      active: false,
      triggerRole: null,
      planetId: null,
      environId: null,
      usedThisOpportunity: false,
    },
    atrocityHistory: [],
    questProgress: { completedQuestIds: [], flags: {} },
    intelMissionVpByRole: { hegemony: 0, insurgent: 0 },
    pendingArchiveTrapPlanetId: null,
    pendingIntelRewardRole: null,
    pendingResourceTheft: null,
    pendingQuestioningResolution: null,
    pendingOrbitalStrike: null,
    pendingSpecialQuest: null,
    ...(scenario.victoryConditionAst !== undefined
      ? { victoryConditionAst: scenario.victoryConditionAst }
      : {}),
    populationHomeworldPlanetIds,
    rng,
    outcome: null,
    checkpointLog: [],
    presentationBeats: [],
    nextBeatSeq: 1,
    nextUnitSeq: 1,
  };
}

interface EventSelectionOutputMaps {
  readonly chosenOptionIdByEventId: Record<EntityId, string | readonly string[]>;
  readonly chosenOperativeIdsByEventId: Record<
    EntityId,
    readonly OperativeId[] | readonly (readonly OperativeId[])[]
  >;
  readonly chosenUnitIdsByEventId: Record<
    EntityId,
    readonly UnitId[] | readonly (readonly UnitId[])[]
  >;
  readonly chosenPossessionIdsByEventId: Record<EntityId, readonly EntityId[]>;
  readonly chosenStatByEventId: Record<EntityId, StatKey | readonly StatKey[]>;
  readonly promptEveryChoiceByEventId: Record<EntityId, boolean>;
}

function decideSeatRedactedEventChoice(
  prompt: SeatRedactedGalacticEventPrompt,
): readonly string[] {
  if (prompt.choiceKind === "choose_one" || prompt.choiceKind === "modify_stat") {
    return prompt.options.length > 0 ? [prompt.options[0]!] : [];
  }
  const opaque = prompt.options.includes(ALTERNATE_CONCEALED_CHOICE_ID)
    ? ALTERNATE_CONCEALED_CHOICE_ID
    : CONCEALED_CHOICE_ID;
  const picks = prompt.options.slice(0, prompt.requiredCount);
  if (prompt.options.includes(opaque)) {
    while (picks.length < prompt.requiredCount) picks.push(opaque);
  }
  return picks;
}

function solveEventChoicesSequentially(
  simState: GalacticState,
  def: GalacticEventDef,
  outMaps: EventSelectionOutputMaps,
  answers?: AssignmentEventAnswer[],
): GalacticState {
  if (def.effects.length === 0) {
    return simState;
  }
  const decide = (prompt: SeatRedactedGalacticEventPrompt): readonly string[] => {
    const selectedIds = decideSeatRedactedEventChoice(prompt);
    answers?.push({ eventId: def.id, chooserRole: prompt.chooserRole, selectedIds });
    return selectedIds;
  };
  const collected = collectGalacticEventChoicesPerSeat(simState, def, {
    insurgent: decide, hegemony: decide,
  });
  const eid = def.id;
  if (
    collected.selections.chosenOptionIdByEventId !== undefined &&
    Object.hasOwn(collected.selections.chosenOptionIdByEventId, eid)
  ) {
    outMaps.chosenOptionIdByEventId[eid] = collected.selections.chosenOptionIdByEventId[eid]!;
  }
  if (
    collected.selections.chosenUnitIdsByEventId !== undefined &&
    Object.hasOwn(collected.selections.chosenUnitIdsByEventId, eid)
  ) {
    outMaps.chosenUnitIdsByEventId[eid] = collected.selections.chosenUnitIdsByEventId[eid]!;
  }
  if (
    collected.selections.chosenOperativeIdsByEventId !== undefined &&
    Object.hasOwn(collected.selections.chosenOperativeIdsByEventId, eid)
  ) {
    outMaps.chosenOperativeIdsByEventId[eid] =
      collected.selections.chosenOperativeIdsByEventId[eid]!;
  }
  if (
    collected.selections.chosenPossessionIdsByEventId !== undefined &&
    Object.hasOwn(collected.selections.chosenPossessionIdsByEventId, eid)
  ) {
    outMaps.chosenPossessionIdsByEventId[eid] =
      collected.selections.chosenPossessionIdsByEventId[eid]!;
  }
  if (
    collected.selections.chosenStatByEventId !== undefined &&
    Object.hasOwn(collected.selections.chosenStatByEventId, eid)
  ) {
    outMaps.chosenStatByEventId[eid] = collected.selections.chosenStatByEventId[eid]!;
  }
  if (
    collected.selections.promptEveryChoiceByEventId !== undefined &&
    Object.hasOwn(collected.selections.promptEveryChoiceByEventId, eid)
  ) {
    outMaps.promptEveryChoiceByEventId[eid] =
      collected.selections.promptEveryChoiceByEventId[eid]!;
  }
  return collected.state;
}

/**
 * Builds deterministic HQ relocation transport ratings whenever a relocatable HQ is in transit,
 * so `runHegemonyCheckpoint` can roll orbital arrival detection without throwing.
 */
export function buildCheckpointRelocationTransport(
  state: GalacticState,
  campaign?: CampaignPack,
): GalacticRelocationTransport | undefined {
  if (
    state.hq.mode !== "relocatable_extension" ||
    state.hq.inTransitDestinationEnvironId === null ||
    state.hq.inTransitDestinationPlanetId === null
  ) {
    return undefined;
  }
  const transports = [...(campaign?.possessions.transports ?? [])].sort((a, b) =>
    compareOrdinal(a.id, b.id),
  );
  const selectedTransport = transports[0];
  const activeInsurgentOps = Object.values(state.operatives)
    .filter((op) => op.role === "insurgent" && op.lane !== "eliminated" && op.lane !== "reserve")
    .sort((a, b) => b.navigation - a.navigation || compareOrdinal(a.id, b.id));
  const pilotNavigation = Math.max(1, activeInsurgentOps[0]?.navigation ?? 2);
  return {
    maneuver: selectedTransport?.maneuver ?? 2,
    pilotNavigation,
    ...(selectedTransport?.ignorePilotNavCap === true ? { ignorePilotNavCap: true } : {}),
  };
}

function createEmptySelectionMaps(): EventSelectionOutputMaps {
  return {
    chosenOptionIdByEventId: {},
    chosenOperativeIdsByEventId: {},
    chosenUnitIdsByEventId: {},
    chosenPossessionIdsByEventId: {},
    chosenStatByEventId: {},
    promptEveryChoiceByEventId: {},
  };
}

function mergeSelectionMapsWithoutOverwrite(
  target: EventSelectionOutputMaps,
  source: EventSelectionOutputMaps,
): void {
  for (const [k, v] of Object.entries(source.chosenOptionIdByEventId)) {
    if (!Object.hasOwn(target.chosenOptionIdByEventId, k)) {
      target.chosenOptionIdByEventId[k] = v;
    }
  }
  for (const [k, v] of Object.entries(source.chosenOperativeIdsByEventId)) {
    if (!Object.hasOwn(target.chosenOperativeIdsByEventId, k)) {
      target.chosenOperativeIdsByEventId[k] = v;
    }
  }
  for (const [k, v] of Object.entries(source.chosenUnitIdsByEventId)) {
    if (!Object.hasOwn(target.chosenUnitIdsByEventId, k)) {
      target.chosenUnitIdsByEventId[k] = v;
    }
  }
  for (const [k, v] of Object.entries(source.chosenPossessionIdsByEventId)) {
    if (!Object.hasOwn(target.chosenPossessionIdsByEventId, k)) {
      target.chosenPossessionIdsByEventId[k] = v;
    }
  }
  for (const [k, v] of Object.entries(source.chosenStatByEventId)) {
    if (!Object.hasOwn(target.chosenStatByEventId, k)) {
      target.chosenStatByEventId[k] = v;
    }
  }
  for (const [k, v] of Object.entries(source.promptEveryChoiceByEventId)) {
    if (!Object.hasOwn(target.promptEveryChoiceByEventId, k)) {
      target.promptEveryChoiceByEventId[k] = v;
    }
  }
}

function simulateClearPlayerTurnTransientFlags(
  state: GalacticState,
  nextTurn: number,
  nextStage: GalacticStage,
): GalacticState {
  const updatedOperatives: Record<EntityId, GalacticOperativeState> = {};
  for (const [id, op] of Object.entries(state.operatives)) {
    updatedOperatives[id] = {
      ...op,
      disturbedThisTurn: false,
      ...(op.healingConsumedThisTurn === true ? { healingConsumedThisTurn: false } : {}),
      ...(op.disabledUntilPhaseEnd === true
        ? { disabled: false, disabledUntilPhaseEnd: false }
        : {}),
    };
  }
  let updatedEnvirons = state.environs;
  let environsChanged = false;
  const nextEnvirons: Record<EnvironId, GalacticEnvironState> = {};
  for (const [eid, env] of Object.entries(state.environs)) {
    if (env.missionPhaseFlags !== undefined) {
      environsChanged = true;
      const { missionPhaseFlags: _expired, ...rest } = env;
      void _expired;
      nextEnvirons[eid] = rest;
    } else {
      nextEnvirons[eid] = env;
    }
  }
  if (environsChanged) {
    updatedEnvirons = nextEnvirons;
  }
  return expireGalacticOperativeStatModifiers(
    {
      ...state,
      environs: updatedEnvirons,
      operatives: updatedOperatives,
      atrocityOpportunity: {
        active: false,
        triggerRole: null,
        planetId: null,
        environId: null,
        usedThisOpportunity: false,
      },
      pendingResourceTheft: null,
      pendingQuestioningResolution: null,
      pendingOrbitalStrike: null,
      pendingSpecialQuest: null,
    },
    {
      expirePhase: true,
      nextTurn,
      nextStage,
      nextPhase: "start",
    },
  );
}

function simulateMidTurnControlAndCleanup(state: GalacticState): GalacticState {
  const updatedPlanets: Record<PlanetId, GalacticPlanetState> = {};
  for (const [pid, planet] of Object.entries(state.planets)) {
    let nextControlState = planet.controlState;
    let nextActualController = planet.actualController;

    if (planet.politicalState !== "destroyed") {
      let hasHegemonyMil = false;
      let hasInsurgentMil = false;
      for (const unit of Object.values(state.units)) {
        if (unit.status !== "on_map" || unit.planetId !== pid) {
          continue;
        }
        if (unit.role === "hegemony") hasHegemonyMil = true;
        if (unit.role === "insurgent") hasInsurgentMil = true;
      }
      const presence = classifyMilitaryPresence(hasHegemonyMil, hasInsurgentMil);
      const cell = lookupPlanetControlCell(
        planet.controlState,
        planet.pdbStatus,
        presence,
        state.ruleset,
      );

      if (cell.note1InterphaseToInsurgent) {
        nextControlState = "insurgent_controlled";
        nextActualController = lookupPlanetControlCell(
          "insurgent_controlled",
          planet.pdbStatus,
          presence,
          state.ruleset,
        ).actualController;
      } else if (
        cell.note3InstantHegemonyControl ||
        (planet.controlState === "rebellion_stopped" && cell.actualController === "hegemony")
      ) {
        nextControlState = "hegemony_controlled";
        nextActualController = lookupPlanetControlCell(
          "hegemony_controlled",
          planet.pdbStatus,
          presence,
          state.ruleset,
        ).actualController;
      } else {
        nextActualController = cell.actualController;
      }
    }

    updatedPlanets[pid] = {
      ...planet,
      controlState: nextControlState,
      actualController: nextActualController,
    };
  }

  const cleaned = enforceGalacticCampRemovalForPlanets(
    simulateClearPlayerTurnTransientFlags(
      {
        ...state,
        planets: updatedPlanets,
      },
      state.turn,
      "pt3_insurgent",
    ),
    Object.keys(state.planets),
  );
  return cleaned.hq.cooldownRemainingPlayerTurns > 0
    ? {
        ...cleaned,
        hq: {
          ...cleaned.hq,
          cooldownRemainingPlayerTurns: cleaned.hq.cooldownRemainingPlayerTurns - 1,
        },
      }
    : cleaned;
}

export function buildEventOptionsForState(
  state: GalacticState,
  targetPhases?: readonly string[],
  answers?: AssignmentEventAnswer[],
): GalacticEventChoiceOptions {
  const outMaps = createEmptySelectionMaps();

  const runActivePhaseBatch = (
    current: GalacticState,
    phases: readonly string[],
    firedSet: Set<string>,
    targetMaps: EventSelectionOutputMaps,
  ): GalacticState => {
    const phaseSet = new Set(phases.map(normalizeGalacticTargetPhase));
    let next = current;
    for (const active of next.galacticEvents.activeEvents) {
      const def = next.galacticEvents.catalog[active.eventId];
      if (
        def === undefined ||
        def.effects.length === 0 ||
        (normalizeGalacticTargetPhase(def.targetPhase) !== "any" &&
          !phaseSet.has(normalizeGalacticTargetPhase(def.targetPhase)))
      ) {
        continue;
      }
      const eventKey = makeGalacticStageEventKey(next, def.id);
      if (firedSet.has(eventKey)) {
        continue;
      }
      next = solveEventChoicesSequentially(next, def, targetMaps, answers);
      firedSet.add(eventKey);
      next = {
        ...next,
        galacticEvents: {
          ...next.galacticEvents,
          firedEventKeysThisStage: [...firedSet],
        },
      };
    }
    return next;
  };

  if (targetPhases !== undefined) {
    if (
      targetPhases.includes("mid_turn_checkpoint") ||
      ((state.stage === "pt2_hegemony" || state.stage === "mid_turn_checkpoint") &&
        (targetPhases.includes("checkpoint") || targetPhases.includes("pt3_insurgent")))
    ) {
      let simState = clearPhaseDisabledOperatives({
        ...state,
        stage: "mid_turn_checkpoint",
      });
      const firedSet = new Set(simState.galacticEvents.firedEventKeysThisStage ?? []);
      const checkpointMaps = createEmptySelectionMaps();
      simState = runActivePhaseBatch(
        simState,
        ["mid_turn_checkpoint", "checkpoint"],
        firedSet,
        checkpointMaps,
      );
      mergeSelectionMapsWithoutOverwrite(outMaps, checkpointMaps);
      if (targetPhases.includes("pt3_insurgent")) {
        simState = simulateMidTurnControlAndCleanup(simState);
        simState = {
          ...simState,
          stage: "pt3_insurgent",
          turnSlot: 3,
          playerTurnOrdinal: simState.playerTurnOrdinal + 1,
          activeRole: "insurgent",
          subPhase: "start",
        };
        simState = placeGalacticWithheldUnits(simState, "insurgent").state;
        const pt3Maps = createEmptySelectionMaps();
        runActivePhaseBatch(
          simState,
          ["pt3_insurgent", "player_turn", "movement"],
          firedSet,
          pt3Maps,
        );
        mergeSelectionMapsWithoutOverwrite(outMaps, pt3Maps);
        return {
          ...outMaps,
          byStage: {
            mid_turn_checkpoint: checkpointMaps,
            pt3_insurgent: pt3Maps,
          },
        };
      }
      return {
        ...outMaps,
        byStage: {
          mid_turn_checkpoint: checkpointMaps,
        },
      };
    }

    if (
      targetPhases.includes("end_of_turn_checkpoint") ||
      ((state.stage === "pt4_hegemony" || state.stage === "end_of_turn_checkpoint") &&
        targetPhases.includes("checkpoint"))
    ) {
      const simState = clearPhaseDisabledOperatives({
        ...state,
        stage: "end_of_turn_checkpoint",
      });
      const firedSet = new Set(simState.galacticEvents.firedEventKeysThisStage ?? []);
      const checkpointMaps = createEmptySelectionMaps();
      runActivePhaseBatch(
        simState,
        ["end_of_turn_checkpoint", "checkpoint"],
        firedSet,
        checkpointMaps,
      );
      mergeSelectionMapsWithoutOverwrite(outMaps, checkpointMaps);
      return {
        ...outMaps,
        byStage: {
          end_of_turn_checkpoint: checkpointMaps,
        },
      };
    }

    let simState: GalacticState;
    if (state.stage === "strategic_assignment") {
      simState = placeGalacticWithheldUnits(
        clearPhaseDisabledOperatives({
          ...state,
          stage: "pt1_insurgent",
          turnSlot: 1,
          activeRole: "insurgent",
          subPhase: "start",
        }),
        "insurgent",
      ).state;
    } else if (
      state.stage === "resource_administration" &&
      targetPhases.includes("strategic_assignment")
    ) {
      simState = clearPhaseDisabledOperatives({
        ...state,
        stage: "strategic_assignment",
        activeRole: "hegemony",
        subPhase: "start",
      });
    } else if (targetPhases.includes("pt2_hegemony")) {
      simState = placeGalacticWithheldUnits(
        {
          ...simulateClearPlayerTurnTransientFlags(state, state.turn, "pt2_hegemony"),
          stage: "pt2_hegemony",
          turnSlot: 2,
          playerTurnOrdinal: state.playerTurnOrdinal + 1,
          activeRole: "hegemony",
          subPhase: "start",
        },
        "hegemony",
      ).state;
    } else if (targetPhases.includes("pt4_hegemony")) {
      simState = placeGalacticWithheldUnits(
        {
          ...simulateClearPlayerTurnTransientFlags(state, state.turn, "pt4_hegemony"),
          stage: "pt4_hegemony",
          turnSlot: 4,
          playerTurnOrdinal: state.playerTurnOrdinal + 1,
          activeRole: "hegemony",
          subPhase: "start",
        },
        "hegemony",
      ).state;
    } else if (targetPhases.includes("pt3_insurgent")) {
      simState = placeGalacticWithheldUnits(
        clearPhaseDisabledOperatives({
          ...state,
          stage: "pt3_insurgent",
          turnSlot: 3,
          activeRole: "insurgent",
          subPhase: "start",
        }),
        "insurgent",
      ).state;
    } else {
      simState = clearPhaseDisabledOperatives({
        ...state,
        subPhase: targetPhases[0] ?? state.subPhase,
      });
      const isPlayerTurnStage =
        simState.stage === "pt1_insurgent" ||
        simState.stage === "pt2_hegemony" ||
        simState.stage === "pt3_insurgent" ||
        simState.stage === "pt4_hegemony";
      if (isPlayerTurnStage && targetPhases.includes("movement")) {
        simState = placeGalacticWithheldUnits(simState, simState.activeRole).state;
      }
    }
    const firedSet = new Set(simState.galacticEvents.firedEventKeysThisStage ?? []);
    runActivePhaseBatch(simState, targetPhases, firedSet, outMaps);
  } else if (state.stage === "galactic_event") {
    let simState: GalacticState = expireGalacticOperativeStatModifiers(
      {
        ...state,
        stage: "galactic_event",
        subPhase: "start",
        activeRole: "hegemony",
      },
      {
        expirePhase: true,
        nextPhase: "start",
      },
    );
    const topId = simState.galacticEvents.drawPile[0];
    if (topId !== undefined) {
      const def = simState.galacticEvents.catalog[topId];
      if (def !== undefined) {
        if (def.duration === "immediate") {
          simState = solveEventChoicesSequentially(simState, def, outMaps);
        } else {
          simState = {
            ...simState,
            galacticEvents: {
              ...simState.galacticEvents,
              activeEvents: [
                ...simState.galacticEvents.activeEvents,
                {
                  eventId: def.id,
                  name: def.name,
                  duration: def.duration,
                  drawnOnTurn: simState.turn,
                  targetPhase: def.targetPhase,
                },
              ],
            },
          };
        }
      }
    }
    const firedSet = new Set(simState.galacticEvents.firedEventKeysThisStage ?? []);
    const galacticStageMaps = createEmptySelectionMaps();
    simState = runActivePhaseBatch(simState, ["galactic_event"], firedSet, galacticStageMaps);
    simState = expireGalacticOperativeStatModifiers(
      {
        ...simState,
        stage: "resource_administration",
        subPhase: "start",
        activeRole: "hegemony",
      },
      {
        expirePhase: false,
        nextStage: "resource_administration",
        nextPhase: "start",
      },
    );
    const adminStageMaps = createEmptySelectionMaps();
    runActivePhaseBatch(simState, ["resource_administration"], firedSet, adminStageMaps);
    mergeSelectionMapsWithoutOverwrite(outMaps, galacticStageMaps);
    mergeSelectionMapsWithoutOverwrite(outMaps, adminStageMaps);
    return {
      ...outMaps,
      byStage: {
        galactic_event: galacticStageMaps,
        resource_administration: adminStageMaps,
      },
    };
  } else {
    let simState: GalacticState = state;
    const activeIds = new Set<EntityId>();
    for (const active of simState.galacticEvents.activeEvents) {
      const def = simState.galacticEvents.catalog[active.eventId];
      if (def === undefined || def.effects.length === 0) {
        continue;
      }
      activeIds.add(def.id);
      simState = solveEventChoicesSequentially(simState, def, outMaps);
    }
    for (const [eid, def] of Object.entries(simState.galacticEvents.catalog)) {
      if (activeIds.has(eid) || def.effects.length === 0) {
        continue;
      }
      solveEventChoicesSequentially(simState, def, outMaps);
    }
  }

  return outMaps;
}

export function buildSetupDeployUnitPlacements(
  state: GalacticState,
  scenario: ScenarioDef,
  role: Role,
): readonly {
  readonly unitTemplateId: UnitTemplateId;
  readonly planetId: PlanetId;
  readonly environId: EnvironId;
}[] {
  const activeEnvirons = Object.values(state.environs)
    .filter((e) => !e.devastated && state.planets[e.planetId]?.politicalState === "active")
    .sort((a, b) => compareOrdinal(a.id, b.id));
  if (activeEnvirons.length === 0) {
    return [];
  }

  const controlledEnvirons = activeEnvirons.filter(
    (e) => state.planets[e.planetId]?.actualController === role,
  );
  const uncontrolledOrOther = activeEnvirons.filter(
    (e) => state.planets[e.planetId]?.actualController !== role,
  );
  const orderedEnvirons = [
    ...(role === "insurgent" ? [...controlledEnvirons].reverse() : controlledEnvirons),
    ...(role === "insurgent" ? [...uncontrolledOrOther].reverse() : uncontrolledOrOther),
  ];

  const remainingCapByEnv = new Map<EnvironId, number>();
  for (const env of orderedEnvirons) {
    let existing = 0;
    for (const u of Object.values(state.units)) {
      if (u.status === "on_map" && u.role === role && u.environId === env.id) {
        existing += 1;
      }
    }
    const maxCap = env.size !== undefined ? env.size : Number.MAX_SAFE_INTEGER;
    remainingCapByEnv.set(env.id, Math.max(0, maxCap - existing));
  }

  const remainingPool = new Map<UnitTemplateId, number>();
  for (const [tplId, count] of Object.entries(state.unitPool)) {
    remainingPool.set(tplId, count);
  }

  const placements: {
    readonly unitTemplateId: UnitTemplateId;
    readonly planetId: PlanetId;
    readonly environId: EnvironId;
  }[] = [];
  let cursor = 0;
  for (const entry of scenario.startingForces[role].units) {
    const tpl = Object.hasOwn(state.unitTemplates, entry.unitTemplateId)
      ? state.unitTemplates[entry.unitTemplateId]
      : undefined;
    if (tpl === undefined || tpl.role !== role || entry.count <= 0) {
      continue;
    }
    for (let i = 0; i < entry.count; i += 1) {
      const poolLeft = remainingPool.get(entry.unitTemplateId) ?? 0;
      if (poolLeft <= 0) {
        break;
      }
      let chosenEnv: GalacticEnvironState | undefined;
      for (let offset = 0; offset < orderedEnvirons.length; offset += 1) {
        const candidate = orderedEnvirons[(cursor + offset) % orderedEnvirons.length]!;
        if ((remainingCapByEnv.get(candidate.id) ?? 0) > 0) {
          chosenEnv = candidate;
          cursor = (cursor + offset + 1) % orderedEnvirons.length;
          break;
        }
      }
      if (chosenEnv === undefined) {
        return placements;
      }
      remainingPool.set(entry.unitTemplateId, poolLeft - 1);
      remainingCapByEnv.set(
        chosenEnv.id,
        (remainingCapByEnv.get(chosenEnv.id) ?? 0) - 1,
      );
      placements.push({
        unitTemplateId: entry.unitTemplateId,
        planetId: chosenEnv.planetId,
        environId: chosenEnv.id,
      });
    }
  }
  return placements;
}

export function runGalacticSingleSeed(
  campaign: CampaignPack,
  scenario: ScenarioDef,
  seed: number,
): {
  readonly turns: number;
  readonly steps: number;
  readonly winner: Role | "none";
  readonly reason: string;
  readonly hash: string;
  readonly infiniteLoop: boolean;
  readonly invariantViolations: readonly string[];
  readonly resources: GalacticState["resources"];
  readonly actionLog: readonly string[];
} {
  let state = buildInitialGalacticStateFromCampaign(campaign, scenario, seed);
  let decisionRng = createRng(seed * 97 + 13);
  const maxSteps = Math.max(800, state.turnLimit * 80);
  let steps = 0;
  let lastOrdinal = 0;
  let infiniteLoop = false;
  const invariantViolations: string[] = [];
  const actionLog: string[] = [];

  const checkInvariants = (s: GalacticState): boolean => {
    if (s.playerTurnOrdinal < lastOrdinal) {
      invariantViolations.push(
        `Non-monotonic playerTurnOrdinal: ${s.playerTurnOrdinal} < ${lastOrdinal}`,
      );
      return false;
    }
    lastOrdinal = s.playerTurnOrdinal;
    if (s.resources.hegemony < 0 || s.resources.hegemony > s.resourceCaps.hegemony) {
      invariantViolations.push(
        `Hegemony resources out of bounds: ${s.resources.hegemony} (cap ${s.resourceCaps.hegemony})`,
      );
      return false;
    }
    if (s.resources.insurgent < 0 || s.resources.insurgent > s.resourceCaps.insurgent) {
      invariantViolations.push(
        `Insurgent resources out of bounds: ${s.resources.insurgent} (cap ${s.resourceCaps.insurgent})`,
      );
      return false;
    }
    if (s.hq.cooldownRemainingPlayerTurns < 0) {
      invariantViolations.push(`Negative HQ cooldown: ${s.hq.cooldownRemainingPlayerTurns}`);
      return false;
    }
    for (const entry of s.checkpointLog) {
      const expected = "relocation_recheck>control_and_cleanup>victory_evaluation>cooldown_decrement";
      if (entry.subSteps.join(">") !== expected) {
        invariantViolations.push(`Invalid checkpoint sub-step order: ${entry.subSteps.join(">")}`);
        return false;
      }
    }
    return true;
  };

  while (steps < maxSteps && state.stage !== "game_over" && state.outcome === null) {
    steps += 1;
    if (!checkInvariants(state)) {
      break;
    }

    if (state.stage === "setup" && state.setupStage === "setup_select_hq") {
      if (state.hq.mode === "disabled") {
        state = {
          ...state,
          setupStage: "setup_deploy_hegemony",
          activeRole: "hegemony",
        };
        continue;
      }
      const eligiblePlanets = Object.keys(state.planets)
        .sort(compareOrdinal)
        .filter((pid) => isPlanetHqEligible(state, pid));
      const eligiblePairs: { readonly planetId: PlanetId; readonly environId: EnvironId }[] = [];
      for (const pid of eligiblePlanets) {
        const p = state.planets[pid]!;
        for (const eid of p.environIds) {
          const env = state.environs[eid];
          if (env !== undefined && !env.devastated && env.isHqEligible) {
            eligiblePairs.push({ planetId: pid, environId: eid });
          }
        }
      }
      if (eligiblePairs.length === 0) {
        throw new Error(
          `Scenario "${scenario.id}" requires Galactic HQ setup (hqMode=${state.hq.mode}) but has 0 legally eligible HQ sites.`,
        );
      }
      const pick = nextInt(decisionRng, 0, eligiblePairs.length - 1, "setup");
      decisionRng = pick.next;
      const chosen = eligiblePairs[pick.value]!;
      if (state.hq.mode === "fixed_baseline") {
        const res = selectFixedBaselineHq(state, chosen.environId);
        state = res.state;
      } else {
        state = {
          ...state,
          hq: {
            ...state.hq,
            locationPlanetId: chosen.planetId,
            locationEnvironId: chosen.environId,
          },
          setupStage: "setup_deploy_hegemony",
          activeRole: "hegemony",
        };
      }
      actionLog.push(`setup:hq:${chosen.planetId}/${chosen.environId}`);
      continue;
    }

    const prompt = buildGalacticPrompt(state, `smoke_p_${steps}`);
    if (prompt !== null) {
      let action: GalacticAction | null = null;
      const assignmentAnswers: AssignmentEventAnswer[] = [];
      switch (prompt.kind) {
        case "galactic.setupPlaceSecrets": {
          const secretIds = Object.keys(state.planetarySecretCatalog).sort(compareOrdinal);
          const eligiblePlanetIds = Object.keys(state.planets)
            .sort(compareOrdinal)
            .filter((pid) => state.planets[pid]!.secretEligible);
          const shuffled = deterministicShuffle(eligiblePlanetIds, decisionRng);
          decisionRng = shuffled.rng;
          const count = Math.min(secretIds.length, shuffled.items.length);
          const placements = Array.from({ length: count }, (_, idx) => ({
            planetId: shuffled.items[idx]!,
            secretId: secretIds[idx]!,
          }));
          action = { kind: "galactic.setupPlaceSecrets", placements };
          break;
        }
        case "galactic.setupArrangeAssignments": {
          const cardIds = Object.keys(state.strategicAssignments.catalog).sort(compareOrdinal);
          const shuffled = deterministicShuffle(cardIds, decisionRng);
          decisionRng = shuffled.rng;
          action = { kind: "galactic.setupArrangeAssignments", orderedCardIds: shuffled.items };
          break;
        }
        case "galactic.setupDeploy": {
          const role = prompt.role;
          const activeEnvirons = Object.values(state.environs)
            .filter((e) => !e.devastated && state.planets[e.planetId]?.politicalState === "active")
            .sort((a, b) => compareOrdinal(a.id, b.id));
          const unitPlacements = buildSetupDeployUnitPlacements(state, scenario, role);
          const roleOps = Object.values(state.operatives)
            .filter(
              (o) =>
                o.role === role &&
                o.lane !== "reserve" &&
                o.lane !== "eliminated" &&
                o.lane !== "prisoner",
            )
            .sort((a, b) => compareOrdinal(a.id, b.id));
          const operativePlacements = roleOps.slice(0, 2).map((op, idx) => {
            const env = activeEnvirons[idx % activeEnvirons.length]!;
            return { operativeId: op.id, planetId: env.planetId, environId: env.id };
          });
          action = { kind: "galactic.setupDeploy", role, unitPlacements, operativePlacements };
          break;
        }
        case "galactic.declareTaxation": {
          const scheduledSlot = getScheduledTaxSlotForTurn(state);
          const taxableProvinces = Object.values(state.provinces)
            .filter(
              (p) =>
                (scheduledSlot === null || p.taxScheduleSlot === scheduledSlot) &&
                !isProvincialCapitalLost(state, p.id),
            )
            .sort((a, b) => compareOrdinal(a.id, b.id));
          if (taxableProvinces.length === 0) {
            const skipRes = skipUnavailableTaxation(state);
            state = skipRes.state;
            actionLog.push(`T${state.turn}:skipTaxation`);
            break;
          }
          const pickProv = nextInt(decisionRng, 0, taxableProvinces.length - 1, "dice");
          decisionRng = pickProv.next;
          const prov = taxableProvinces[pickProv.value]!;
          const rates: Record<PlanetId, TaxRateChoice> = {};
          const choices: readonly TaxRateChoice[] = ["full", "reduced", "waived"];
          for (const p of Object.values(state.planets)) {
            if (p.provinceId !== prov.id || p.politicalState === "destroyed") continue;
            if (p.isCentralGovernmentSeat) {
              rates[p.id] = "waived";
            } else {
              const rPick = nextInt(decisionRng, 0, choices.length - 1, "dice");
              decisionRng = rPick.next;
              rates[p.id] = choices[rPick.value]!;
            }
          }
          action = {
            kind: "galactic.declareTaxation",
            provinceId: prov.id,
            ratesByPlanetId: rates,
          };
          break;
        }
        case "galactic.payUpkeep": {
          let budget = state.resources.hegemony;
          const paidUnitIds: EntityId[] = [];
          const paidPdbPlanetIds: PlanetId[] = [];
          for (const u of Object.values(state.units).sort((a, b) => compareOrdinal(a.id, b.id))) {
            if (u.status !== "on_map" || u.role !== "hegemony") continue;
            const tpl = state.unitTemplates[u.templateId];
            if (tpl !== undefined && tpl.upkeepCost > 0 && budget >= tpl.upkeepCost) {
              paidUnitIds.push(u.id);
              budget -= tpl.upkeepCost;
            }
          }
          for (const p of Object.values(state.planets).sort((a, b) => compareOrdinal(a.id, b.id))) {
            if (
              p.politicalState === "active" &&
              p.actualController === "hegemony" &&
              p.pdbLevel === 2 &&
              p.pdbStatus === "up" &&
              budget >= 2
            ) {
              paidPdbPlanetIds.push(p.id);
              budget -= 2;
            }
          }
          action = { kind: "galactic.payUpkeep", paidUnitIds, paidPdbPlanetIds };
          break;
        }
        case "galactic.purchaseUnits": {
          action = { kind: "galactic.purchaseUnits", role: prompt.role, purchases: [] };
          break;
        }
        case "galactic.adjustPdbPosture": {
          action = { kind: "galactic.adjustPdbPosture", role: prompt.role, adjustments: [] };
          break;
        }
        case "galactic.revealAssignment": {
          action = { kind: "galactic.revealAssignment" };
          buildEventOptionsForState(state, ["pt1_insurgent", "player_turn", "movement"], assignmentAnswers);
          break;
        }
        case "galactic.reconstructAssignments": {
          const cardIds = Object.keys(state.strategicAssignments.catalog).sort(compareOrdinal);
          const shuffled = deterministicShuffle(cardIds, decisionRng);
          decisionRng = shuffled.rng;
          action = { kind: "galactic.reconstructAssignments", orderedCardIds: shuffled.items };
          break;
        }
        case "galactic.archiveRemoveTrap": {
          action = {
            kind: "galactic.archiveRemoveTrap",
            planetId: state.pendingArchiveTrapPlanetId!,
          };
          break;
        }
        case "galactic.chooseIntelReward": {
          action = {
            kind: "galactic.chooseIntelReward",
            reward: { kind: "peek_next_assignment" },
          };
          break;
        }
        case "galactic.resourceTheft": {
          action = {
            kind: "galactic.resourceTheft",
            operativeId: state.pendingResourceTheft!.operativeId,
            targetPlanetId: state.pendingResourceTheft!.targetPlanetId,
            skip: true,
          };
          break;
        }
        case "galactic.questionPrisoner": {
          action = {
            kind: "galactic.questionPrisoner",
            interrogatorId: state.pendingQuestioningResolution!.interrogatorId,
            prisonerId: state.pendingQuestioningResolution!.prisonerId,
            mode: "resolve",
          };
          break;
        }
        case "galactic.orbitalStrike": {
          action = {
            kind: "galactic.orbitalStrike",
            actorRole: state.pendingOrbitalStrike!.actorRole,
            operativeId: state.pendingOrbitalStrike!.operativeId,
            targetPlanetId: state.pendingOrbitalStrike!.targetPlanetId,
            targetEnvironId: state.pendingOrbitalStrike!.targetEnvironId,
            attributeUsed: "navigation",
            abort: true,
          };
          break;
        }
        case "galactic.specialQuest": {
          action = {
            kind: "galactic.specialQuest",
            questId: state.pendingSpecialQuest!.questId,
            operativeId: state.pendingSpecialQuest!.operativeId,
            targetPlanetId: state.pendingSpecialQuest!.targetPlanetId,
            defer: true,
          };
          break;
        }
        default:
          break;
      }

      if (action !== null) {
        const check = validateGalacticAction(state, action, prompt.role, assignmentAnswers);
        if (!check.valid) {
          throw new Error(
            `Galactic action "${action.kind}" rejected on T${state.turn}/${state.stage}: ${check.reason}`,
          );
        }
        const res = applyGalacticAction(state, action, prompt.role, assignmentAnswers);
        state = res.state;
        actionLog.push(`T${state.turn}:${action.kind}`);
      }
      continue;
    }

    if (state.stage === "galactic_event") {
      const res = resolveGalacticEventStage(state, buildEventOptionsForState(state));
      state = res.state;
      actionLog.push(`T${state.turn}:galactic_event`);
    } else if (state.stage === "resource_administration") {
      const res = finishResourceAdministrationStage(
        state,
        buildEventOptionsForState(state, ["strategic_assignment"]),
      );
      state = res.state;
      actionLog.push(`T${state.turn}:finish_resource_admin`);
    } else if (state.stage === "pt1_insurgent" || state.stage === "pt3_insurgent") {
      const m1 = advanceGalacticSubPhase(
        state,
        "movement",
        buildEventOptionsForState(state, ["movement"]),
      );
      state = m1.state;
      if (state.stage === "game_over") continue;
      const m2 = advanceGalacticSubPhase(
        state,
        "opposing_search",
        buildEventOptionsForState(state, ["opposing_search"]),
      );
      state = m2.state;
      if (state.stage === "game_over") continue;
      const m3 = advanceGalacticSubPhase(
        state,
        "missions",
        buildEventOptionsForState(state, ["missions"]),
      );
      state = m3.state;
      if (state.stage === "game_over") continue;
      const endPt = finishInsurgentPlayerTurn(
        state,
        buildEventOptionsForState(state, [
          state.stage === "pt1_insurgent" ? "pt2_hegemony" : "pt4_hegemony",
          "player_turn",
          "movement",
        ]),
      );
      state = endPt.state;
      actionLog.push(`T${state.turn}:end_${state.turnSlot}`);
    } else if (state.stage === "pt2_hegemony" || state.stage === "pt4_hegemony") {
      const m1 = advanceGalacticSubPhase(
        state,
        "movement",
        buildEventOptionsForState(state, ["movement"]),
      );
      state = m1.state;
      if (state.stage === "game_over") continue;
      const m2 = advanceGalacticSubPhase(
        state,
        "opposing_search",
        buildEventOptionsForState(state, ["opposing_search"]),
      );
      state = m2.state;
      if (state.stage === "game_over") continue;
      const m3 = advanceGalacticSubPhase(
        state,
        "missions",
        buildEventOptionsForState(state, ["missions"]),
      );
      state = m3.state;
      if (state.stage === "game_over") continue;
      const checkpointEventOptions =
        state.turnSlot === 2
          ? buildEventOptionsForState(state, [
              "mid_turn_checkpoint",
              "checkpoint",
              "pt3_insurgent",
              "player_turn",
              "movement",
            ])
          : buildEventOptionsForState(state, ["end_of_turn_checkpoint", "checkpoint"]);
      const relocationTransport = buildCheckpointRelocationTransport(state, campaign);
      const cp = runHegemonyCheckpoint(state, {
        ...checkpointEventOptions,
        ...(relocationTransport !== undefined ? { relocationTransport } : {}),
      });
      state = cp.state;
      actionLog.push(`T${state.turn}:checkpoint_${state.checkpointLog.length}`);
    } else {
      infiniteLoop = true;
      break;
    }
  }

  checkInvariants(state);

  if (steps >= maxSteps && state.stage !== "game_over") {
    infiniteLoop = true;
  }

  const hash = computeCanonicalFingerprint({
    turn: state.turn,
    playerTurnOrdinal: state.playerTurnOrdinal,
    outcome: state.outcome,
    resources: state.resources,
    planets: state.planets,
    environs: state.environs,
    units: state.units,
    operatives: state.operatives,
    hq: state.hq,
    galacticEvents: {
      drawPile: state.galacticEvents.drawPile,
      activeEvents: state.galacticEvents.activeEvents,
      resolvedEventIds: state.galacticEvents.resolvedEventIds,
    },
    strategicAssignments: {
      queueOrder: state.strategicAssignments.queueOrder,
      nextIndex: state.strategicAssignments.nextIndex,
      activeCardId: state.strategicAssignments.activeCardId,
      restrictionsLifted: state.strategicAssignments.restrictionsLifted,
    },
    planetarySecrets: state.planetarySecrets,
    checkpointLog: state.checkpointLog,
    rng: state.rng,
    actionLog,
  });

  return {
    turns: state.outcome?.turn ?? state.turn,
    steps,
    winner: state.outcome?.winner ?? "none",
    reason: state.outcome?.reason ?? "incomplete",
    hash,
    infiniteLoop,
    invariantViolations,
    resources: state.resources,
    actionLog,
  };
}

// ============================================================================
// Public Smoke Runner & CLI
// ============================================================================

export async function runTierSmoke(
  campaign: CampaignPack,
  scenarioId: string,
  options: { readonly seeds: number; readonly seedStart?: number; readonly multiProfile?: boolean },
): Promise<TierSmokeReport> {
  const scenario = campaign.scenarios.find((s) => s.id === scenarioId);
  if (scenario === undefined) {
    throw new Error(
      `Scenario "${scenarioId}" not found in campaign "${campaign.manifest.id}". Available: ${campaign.scenarios.map((s) => s.id).join(", ")}`,
    );
  }
  const compiled = compileRuleset(scenario.ruleset);
  const seedsCount = Math.max(1, options.seeds);
  const seedStart = options.seedStart ?? 1;

  let faults = 0;
  let infiniteLoops = 0;
  let invariantViolations = 0;
  let replayMismatches = 0;
  let completedComparisons = 0;
  let completedSeeds = 0;
  let totalTurns = 0;
  let minTurns = Number.POSITIVE_INFINITY;
  let maxTurns = 0;
  const outcomesByWinner: Record<string, number> = {};
  const sampleHashes: { readonly seed: number; readonly hash: string; readonly turns: number }[] = [];
  const errors: string[] = [];

  for (let i = 0; i < seedsCount; i += 1) {
    const seed = seedStart + i;
    try {
      let run1;
      let run2;
      let mismatch: string | undefined;
      if (compiled.config.tier === "star_system") {
        run1 = await runStarSystemSingleSeed(campaign, scenario, seed);
        run2 = await runStarSystemSingleSeed(campaign, scenario, seed);
      } else if (compiled.config.tier === "province") {
        run1 = await runProvinceSingleSeed(campaign, scenario, seed, options.multiProfile
          ? { rulesetOverride: provinceProfiles[i % provinceProfiles.length]! } : undefined);
        if (!run1.replayMatched) mismatch = run1.replayMismatchDetail ?? "Province replay mismatch";
      } else {
        run1 = runGalacticSingleSeed(campaign, scenario, seed);
        run2 = runGalacticSingleSeed(campaign, scenario, seed);
      }

      completedComparisons += 1;
      completedSeeds += 1;
      if (run1.infiniteLoop) {
        infiniteLoops += 1;
        errors.push(`Seed ${seed}: infinite loop detected.`);
      }
      if (run1.invariantViolations.length > 0) {
        invariantViolations += run1.invariantViolations.length;
        for (const v of run1.invariantViolations) {
          errors.push(`Seed ${seed} invariant: ${v}`);
        }
      }
      if (mismatch !== undefined) {
        replayMismatches += 1;
        errors.push(`Seed ${seed}: ${mismatch}`);
      } else if (run2 && run1.hash !== run2.hash) {
        replayMismatches += 1;
        errors.push(`Seed ${seed}: replay hash mismatch (${run1.hash} !== ${run2.hash}).`);
      }

      totalTurns += run1.turns;
      if (run1.turns < minTurns) minTurns = run1.turns;
      if (run1.turns > maxTurns) maxTurns = run1.turns;
      outcomesByWinner[run1.winner] = (outcomesByWinner[run1.winner] ?? 0) + 1;
      if (sampleHashes.length < 5) {
        sampleHashes.push({ seed, hash: run1.hash, turns: run1.turns });
      }
    } catch (err) {
      faults += 1;
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`Seed ${seed} fault: ${msg}`);
    }
  }

  const replayParityPercent =
    completedComparisons > 0
      ? Math.round(((completedComparisons - replayMismatches) / completedComparisons) * 10000) / 100
      : 0;

  return {
    campaignId: campaign.manifest.id,
    scenarioId: scenario.id,
    tier: compiled.config.tier,
    hqMode: compiled.hqMode,
    seedsRun: seedsCount,
    faults,
    infiniteLoops,
    invariantViolations,
    replayMismatches,
    replayParityPercent,
    minTurns: minTurns === Number.POSITIVE_INFINITY ? 0 : minTurns,
    maxTurns,
    avgTurns: completedSeeds > 0 ? Math.round((totalTurns / completedSeeds) * 100) / 100 : 0,
    outcomesByWinner,
    sampleHashes,
    errors,
  };
}

export function parseCliArgs(argv: readonly string[]): {
  readonly campaignDir: string;
  readonly scenarioId: string;
  readonly seeds: number;
  readonly seedStart: number;
  readonly multiProfile: boolean;
} {
  let campaignDir = "";
  let scenarioId = "";
  let seeds = 50;
  let seedStart = 1;
  let multiProfile = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--multi-profile") {
      multiProfile = true;
    } else if (arg === "--campaign" && argv[i + 1] !== undefined) {
      campaignDir = argv[i + 1]!;
      i += 1;
    } else if (arg === "--scenario" && argv[i + 1] !== undefined) {
      scenarioId = argv[i + 1]!;
      i += 1;
    } else if (arg === "--seeds" && argv[i + 1] !== undefined) {
      seeds = Number.parseInt(argv[i + 1]!, 10);
      i += 1;
    } else if (arg === "--seed-start" && argv[i + 1] !== undefined) {
      seedStart = Number.parseInt(argv[i + 1]!, 10);
      i += 1;
    }
  }

  if (campaignDir.length === 0 || scenarioId.length === 0 || !Number.isFinite(seeds) || seeds < 1) {
    throw new Error(
      "Usage: node dist/scripts/smoke-tiers.js --campaign <dir> --scenario <id> --seeds <N> [--seed-start <S>] [--multi-profile]",
    );
  }
  return { campaignDir, scenarioId, seeds, seedStart, multiProfile };
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  const loaded = loadCampaignPackFromDir(path.resolve(args.campaignDir));
  if (!loaded.ok) {
    console.error(`Campaign validation FAILED (${args.campaignDir}):`);
    for (const err of loaded.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  runTierSmoke(loaded.value, args.scenarioId, {
    seeds: args.seeds,
    seedStart: args.seedStart,
    multiProfile: args.multiProfile,
  })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (
        report.faults > 0 ||
        report.infiniteLoops > 0 ||
        report.invariantViolations > 0 ||
        report.replayMismatches > 0
      ) {
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
