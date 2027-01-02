import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  ProvinceHeuristicAgentV2, UniformRandomAgentV2, AggressiveRandomAgentV2, createCandidateLegalActionSpace,
  createDecisionContext, createObserveContext, resolveProvinceAiProfileConfig,
  type DecisionRequest, type AiDifficulty, type AiPersonality, type PlayerAgentV2,
} from "../engine/ai/index.js";
import type { CampaignPack } from "../engine/core/campaign.js";
import { resolveEffectiveUnitTemplate } from "../engine/core/unit-resolve.js";
import type { Role } from "../engine/core/ids.js";
import type { DecisionKind } from "../engine/core/decisions.js";
import { LocalGameHost } from "../engine/core/host.js";
import { loadCampaignPackFromDir } from "../engine/loader/node.js";
import { compileRuleset, computeCanonicalFingerprint } from "../engine/rules/compile.js";
import { buildLegalActionSpace } from "../engine/rules/forward-model/index.js";
import { composeProvinceKernel } from "../engine/rules/province/kernel.js";
import { createProvinceInitialState } from "../engine/rules/province/session.js";
import { buildPublicCatalog } from "../engine/rules/star-system.js";

export function deriveSeed(suiteSeed: string, ...parts: readonly (string | number)[]) {
  return createHash("sha256").update(JSON.stringify([suiteSeed, ...parts])).digest().readUInt32BE() || 1;
}
export function deriveSeedString(suiteSeed: string, ...parts: readonly (string | number)[]) {
  return String(deriveSeed(suiteSeed, ...parts));
}

type Exploit = "bait_decoy_spam" | "stalling" | "reload_probing" | "hq_shuffle_loops";
interface Contestant {
  id: string;
  difficulty: AiDifficulty;
  personality?: AiPersonality;
  policy?: "uniform" | "aggressive" | Exploit;
}
type Counts = Record<string, number>;
function increment(counts: Counts, key: string, amount = 1) {
  counts[key] = (counts[key] ?? 0) + amount;
}

// Probing repeats a public choice across equivalent prompts. No rollback or host access.
function exploit(policy: Exploit, request: DecisionRequest) {
  const actions = request.legalActions.enumerate(256);
  const priority = ({ type, data: d = {} }: typeof actions[number]) => {
    const pass = d["pass"] || d["skip"] || d["choice"] === "stop" || d["relocate"] === false;
    switch (policy) {
      case "stalling": return pass ? 3 : Object.keys(d).length === 0 ? 2 : 0;
      case "hq_shuffle_loops": return d["relocate"] === true ? 4 : type.startsWith("hq.") && !pass ? 3 : 0;
      case "bait_decoy_spam": return pass ? 0 : type === "ops.move" || type === "reaction.move" ? 4 :
        type === "missions.assign" && (d["assignments"] as unknown[])?.length ? 3 : 1;
      case "reload_probing": return !pass && /search|sweep|draw|intercept/i.test(type) ? 4 : pass ? 0 : 1;
    }
  };
  return actions.reduce((best, action) => priority(action) > priority(best) ? action : best);
}

async function play(campaign: CampaignPack, scenarioId: string, suite: string, index: number,
  insurgent: Contestant, hegemony: Contestant) {
  const scenario = campaign.scenarios.find(s => s.id === scenarioId)!;
  const ruleset = compileRuleset(scenario.ruleset);
  const matchSeed = deriveSeed(suite, "match", index);
  const host = new LocalGameHost(createProvinceInitialState({ campaign, scenarioId, seed: matchSeed }), {
    kernel: composeProvinceKernel({ campaign, ruleset }),
  });
  const boot = host.bootstrap();
  assert(boot.ok, JSON.stringify(boot));
  const catalog = { ...buildPublicCatalog(campaign, scenarioId, ruleset.config), ...host.getRoleView("insurgent").catalog };
  const rules = { catalog, ruleset: catalog.ruleset, rulesHash: computeCanonicalFingerprint(catalog) };
  function seat(role: Role, c: Contestant) {
    const agentSeed = deriveSeedString(suite, "agent", c.id, index, role);
    const profile = resolveProvinceAiProfileConfig(c.difficulty, c.personality);
    const agent: PlayerAgentV2 = c.policy === "uniform" ? new UniformRandomAgentV2({ role }) :
      c.policy === "aggressive" ? new AggressiveRandomAgentV2({ role }) :
      new ProvinceHeuristicAgentV2({ role, agentSeed, difficulty: c.difficulty, personality: c.personality ?? "balanced" });
    const initialObserved = host.getObservedStateV2(role);
    agent.init(rules, { role, campaignId: campaign.manifest.id, scenarioId, initialObserved }, profile);
    return { agent, agentSeed, profile, cursor: initialObserved.obsSeq + 1, policy: c.policy };
  }
  const seats = { insurgent: seat("insurgent", insurgent), hegemony: seat("hegemony", hegemony) };
  const streams = [seats.insurgent.agentSeed, seats.hegemony.agentSeed];
  assert(insurgent.id !== hegemony.id && new Set(streams).size === 2, "Duplicate contestant stream");
  const digest = createHash("sha256");
  const missions: Counts = {};
  const purchasedTerrain: Partial<Record<Role, string>> = {};
  const purchasing = new Set<Role>();
  const bought = new Set<string>();
  const swept = new Set<string>();
  const units = new Map(catalog.units.map(t => [t.id, resolveEffectiveUnitTemplate(t, "province")]));
  const raised = new Set<string>();
  const environs = new Map(catalog.systems.flatMap(s => s.planets.flatMap(p =>
    p.environs.map(e => [e.id, e] as const))));
  let rawAgentFaults = 0, illegalActions = 0, engineFaults = 0, failure = "";
  for (let step = 0; step < 10000; step++) {
    const first = host.getWireDecisionRequest("insurgent");
    const role = first ? "insurgent" : "hegemony";
    const wire = first ?? host.getWireDecisionRequest(role);
    if (!wire) break;
    const seat = seats[role];
    const batch = host.getObservationBatch(role, seat.cursor);
    const observed = batch.snapshot;
    const { promptOrdinal, kind, context, deadlinePhase } = wire;
    // Use the focused hub prompt. The public union may otherwise attach the
    // focused prompt's context to a different tab's action.
    const { availableKinds, ...focused } = context;
    let legalActions = buildLegalActionSpace(observed, rules, { kind, context:
      kind === "missions.chooseEnviron" ? { ...focused, canPass: false } : focused });
    if (kind === "missions.drawOrStop" || kind === "missions.bankOrContinue") {
      legalActions = createCandidateLegalActionSpace(legalActions.enumerate().map(a =>
        ({ type: kind, data: { decision: a.data?.["decision"] } })));
    }
    const sweepKey = (data?: Readonly<Record<string, unknown>>) =>
      [observed.turn, observed.phase, data?.["environId"], data?.["mode"]].join("/");
    if (kind === "hq.sweep") {
      const candidates = legalActions.enumerate(64).filter(a => a.data?.["pass"] || !swept.has(sweepKey(a.data)));
      if (candidates.length) legalActions = createCandidateLegalActionSpace(candidates);
    }
    // Bound both seats equally. Keep contested routes and personal flights.
    if (["ops.move", "reaction.move", "space.move", "space.hyperjump", "landing.surfaceMove"].includes(kind)) {
      const drafts = [...legalActions.enumerate(48)];
      if ((kind === "ops.move" || kind === "space.move") && Array.isArray(availableKinds) &&
          availableKinds.includes("space.hyperjump")) {
        const jumps = buildLegalActionSpace(observed, rules, { kind: "space.hyperjump", context: focused });
        drafts.push(...jumps.enumerate(16).filter(a => !a.data?.["pass"]));
      }
      const stacks = [...observed.planets.flatMap(p => p.environs), ...Object.values(observed.orbits ?? {})];
      const candidates = drafts.filter(({ data, type }) => {
        const mover = data?.["mover"] as {
          kind?: string; transportId?: string; pilotId?: string; unitIds?: string[];
          passengerIds?: string[]; declaredItemIds?: string[]; escortOperativeIds?: string[];
        } | undefined;
        if (type === "space.hyperjump" && kind !== type &&
            (kind === "ops.move") !== (mover?.kind === "personal_transport")) return false;
        // Reassigned ships can have stale locations even when the pilot is eligible.
        const transportId = mover?.transportId ?? data?.["transportId"];
        if (transportId) {
          const ship = catalog.transports.find(t => t.id === transportId);
          const pilot = ship?.exclusivePilotId ?? ship?.ownerOperativeId;
          if (pilot && pilot !== (mover?.pilotId ?? data?.["pilotId"])) return false;
        }
        // Foot and reaction moves can leave a pilot's transport behind.
        const walkers = data?.["passengerIds"] as string[] | undefined;
        if ((data?.["mode"] === "foot" || kind === "reaction.move") && stacks.some(s =>
          s.operatives.some(o => o.transportId && (walkers?.includes(o.id) || data?.["operativeId"] === o.id)))) return false;
        if (mover?.passengerIds?.length || mover?.declaredItemIds?.length || (kind === "reaction.move" && data?.["transportId"]) ||
            mover?.escortOperativeIds?.length || (mover?.unitIds?.length ?? 0) > 1) return false;
        const dest = data?.["destination"] as { planetId?: string; environId?: string } | undefined;
        if (dest?.planetId && observed.orbits?.[dest.planetId]?.military.some(m => m.role !== role)) return false;
        const target = dest?.environId ?? data?.["targetEnvironId"] ?? data?.["destinationEnvironId"];
        const ids = typeof data?.["unitId"] === "string" ? [data["unitId"]] :
          mover?.unitIds ?? data?.["landingUnitIds"] as string[] | undefined;
        if (typeof target !== "string" || !ids) return true;
        const site = observed.planets.flatMap(p => p.environs).find(e => e.id === target);
        // Spread arrivals across sites within a movement segment.
        if (site?.military.some(m => m.kind === "revealed_unit" && observed.movedUnitIds?.includes(m.unitId))) return false;
        const friendly = site?.military.filter(m => m.role === role).length ?? 0;
        if (friendly + ids.length > (environs.get(target)?.size ?? 0)) return false;
        const defenders = site?.military.filter(m => m.role !== role) ?? [];
        // Losses involving hidden-strength combatants can invalidate reveal grants.
        if (defenders.some(m => m.kind === "concealed_stack")) return false;
        return !stacks.some(s => s.military.some(m => m.kind === "revealed_unit" && ids.includes(m.unitId) &&
          ((m.environAffinity && m.environAffinity !== environs.get(target)?.environType) ||
           (defenders.length && units.get(m.templateId)?.hiddenStrength))));
      });
      if (candidates.length) legalActions = createCandidateLegalActionSpace(candidates);
    }
    if (kind === "province.purchaseUnits" || kind === "province.upgradePdb") {
      const candidates = legalActions.enumerate(16).filter(a => {
        if (a.data?.["pass"]) return true;
        if (kind === "province.upgradePdb") {
          const id = a.data?.["planetId"];
          return a.data?.["action"] !== "reduce_level" && !raised.has(observed.turn + "/" + id) &&
            observed.planets.some(p => p.id === id && p.controlState === role + "_controlled");
        }
        const lines = a.data?.["purchases"] as { count: number; environType?: string; unitTemplateId: string }[] | undefined;
        if (!lines || lines.length !== 1 || lines[0]!.count !== 1) return false;
        const terrain = lines[0]!.environType;
        if (observed.phase !== "setup_purchase_deploy") {
          // Limit recurring purchases to one locally deployable ship per turn.
          // Off-map manifests require a coordinated cargo and entry plan.
          const line = lines[0]!;
          return !bought.has(role + observed.turn) &&
            units.get(line.unitTemplateId)?.mobile && units.get(line.unitTemplateId)?.spaceCapable &&
            observed.planets.some(p => p.actualController === role && catalog.systems.some(s =>
              s.planets.some(def => def.id === p.id && (def.isProvincialCapital || def.isCentralGovernmentSeat ||
                catalog.provinces?.some(a => a.capitalPlanetId === p.id)))));
        }
        if (role === "hegemony") return true;
        return observed.planets.some(p => (p.controlState === "insurgent_controlled" || p.controlState === "rebellion" ||
          scenario.startingInsurgentDeploymentPlanetIds?.includes(p.id)) && p.environs.some(e =>
            catalog.systems.some(s => s.planets.some(t => t.environs.some(d =>
              d.id === e.id && d.environType === terrain && e.military.length < d.size)))));
      });
      if (candidates.length) legalActions = createCandidateLegalActionSpace(candidates);
    }
    // The enumerator offers single-destination drafts. Build a split placement
    // for mixed batches, checking every prefix and the final public predicate.
    if (kind === "province.deployReinforcements" && observed.setupPool?.length) {
      const setup = observed.phase === "setup_purchase_deploy";
      const designated = role === "insurgent" && setup && !observed.planets.some(p =>
        p.controlState === "insurgent_controlled" || p.controlState === "rebellion");
      const planets = [...observed.planets];
      if (role === "hegemony") planets.reverse();
      const sites = planets.filter(p => !designated || scenario.startingInsurgentDeploymentPlanetIds?.includes(p.id))
        .flatMap(p => [...p.environs.filter(e => !e.military.some(m => m.role !== role))
          .map(e => ({ kind: "environ", environId: e.id })), { kind: "orbit", planetId: p.id }]);
      const placements: unknown[] = [];
      const affinities = structuredClone(catalog.startingForceAffinitiesByRole?.[role] ?? {});
      const data = { role, deploymentKind: setup || purchasing.has(role) ? "staged_purchase" : "scheduled_reinforcement", placements };
      for (const u of observed.setupPool) {
        const prefix = buildLegalActionSpace(observed, rules, { kind, context: { ...context, queuedReinforcementCount: placements.length + 1 } });
        const affinity = u.environAffinity ?? purchasedTerrain[role] ?? (setup
          ? Object.entries(affinities[u.templateId] ?? {}).find(([, n]) => n > 0)?.[0]
          : catalog.scheduledReinforcements?.find(r => r.role === role && r.unitTemplateId === u.templateId)?.environType);
        if (setup && affinity && !u.environAffinity && !purchasedTerrain[role]) (affinities[u.templateId] as Counts)[affinity]!--;
        const destination = sites.find(destination => (!affinity || !("environId" in destination) ||
          environs.get(destination.environId)?.environType === affinity) &&
          prefix.contains({ type: kind, data: {
          ...data, placements: [...placements, { unitIds: [u.id], destination }],
        } }));
        if (!destination) break;
        placements.push({ unitIds: [u.id], destination });
      }
      if (legalActions.contains({ type: kind, data })) legalActions = createCandidateLegalActionSpace([{ type: kind, data }]);
    }
    const request = { observed, promptOrdinal, kind, context, deadlinePhase, legalActions };
    let action;
    try {
      const { budget } = seat.profile;
      if (batch.events.length) seat.agent.observe(batch, createObserveContext(seat.agentSeed, budget.maxBeliefParticles));
      seat.cursor = batch.toSeq + 1;
      action = seat.policy && seat.policy !== "uniform" && seat.policy !== "aggressive"
        ? exploit(seat.policy, request)
        : (await seat.agent.decide(request, createDecisionContext(seat.agentSeed, observed.obsSeq, promptOrdinal, budget))).action;
    } catch (error) {
      rawAgentFaults++;
      failure = kind + " " + String(error);
      break;
    }
    const result = legalActions.contains(action) && host.submitSessionDecision(role, {
      decisionToken: wire.decisionToken, action: { kind: action.type as DecisionKind, payload: action.data ?? {} },
    });
    if (!result || !result.ok) {
      if (result && result.code === "ENGINE_FAULT") engineFaults++;
      else illegalActions++;
      failure = kind + " " + JSON.stringify([action, result]);
      break;
    }
    digest.update(JSON.stringify([role, action]));
    if (kind === "hq.sweep") swept.add(sweepKey(action.data));
    if (kind === "province.upgradePdb") raised.add(observed.turn + "/" + action.data?.["planetId"]);
    if (kind === "province.deployReinforcements") {
      delete purchasedTerrain[role];
      purchasing.delete(role);
    }
    if (kind === "province.purchaseUnits") {
      if (!action.data?.["pass"]) {
        purchasing.add(role);
        if (observed.phase !== "setup_purchase_deploy") bought.add(role + observed.turn);
      }
      const terrain = (action.data?.["purchases"] as { environType?: string }[])?.[0]?.environType;
      if (terrain) purchasedTerrain[role] = terrain;
    }
    if (action.type === "missions.assign") {
      for (const group of action.data?.["assignments"] as { missionCode: string }[] ?? [])
        increment(missions, role + "/" + group.missionCode);
    }
  }
  const end = host.getObservedStateV2("insurgent");
  const outcome = end.terminalOutcome;
  if (!outcome && !failure) {
    failure = "Host stopped before termination";
    engineFaults++;
  }
  return { matchSeed, streams, actionDigest: digest.digest("hex"), turns: outcome?.endedAtTurn ?? end.turn,
    ...(outcome && { insurgentVp: outcome.finalVp.insurgent }),
    score: outcome?.winner === "insurgent" ? 1 : outcome?.winner === "hegemony" ? 0 : 0.5,
    missions, rawAgentFaults, illegalActions, engineFaults, failure };
}

type Band = readonly [number, number];
type TostOptions = { readonly equivalenceBand?: Band; readonly alpha?: number };

function logGamma(x: number): number {
  let shift = 0;
  while (x < 12) shift -= Math.log(x++);
  const q = 1 / (x * x);
  return shift + (x - 0.5) * Math.log(x) - x + Math.log(2 * Math.PI) / 2 +
    (1 / 12 + q * (-1 / 360 + q * (1 / 1260 + q * (-1 / 1680 + q / 1188)))) / x;
}

// Modified Lentz recurrence for the regularized incomplete beta.
function beta(x: number, a: number, b: number): number {
  if (x <= 0 || x >= 1) return x;
  if (x > (a + 1) / (a + b + 2)) return 1 - beta(1 - x, b, a);
  const safe = (v: number) => Math.abs(v) < 1e-300 ? 1e-300 : v;
  let c = 1, d = 1 / safe(1 - (a + b) * x / (a + 1)), f = d;
  function update(k: number) {
    d = 1 / safe(1 + k * d);
    c = safe(1 + k / c);
    f *= c * d;
    return c * d;
  }
  for (let m = 1; m <= 10000; m++) {
    const j = a + 2 * m;
    update(m * (b - m) * x / ((j - 1) * j));
    const ratio = update(-(a + m) * (a + b + m) * x / (j * (j + 1)));
    if (Math.abs(1 - ratio) < 1e-14)
      return f / a * Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log1p(-x));
  }
  throw Error("Incomplete beta failed to converge");
}

export function studentTCdf(t: number, df: number): number {
  assert(Number.isFinite(df) && df > 0 && !Number.isNaN(t));
  const tail = beta(df / (df + t * t), df / 2, 0.5) / 2;
  return t < 0 ? tail : 1 - tail;
}
export function studentTQuantile(p: number, df: number): number {
  assert(p > 0 && p < 1 && df > 0 && Number.isFinite(df));
  if (p === 0.5) return 0;
  const target = Math.min(p, 1 - p);
  let lo = 0, hi = 1;
  while (studentTCdf(-hi, df) > target) hi *= 2;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (studentTCdf(-mid, df) > target) lo = mid;
    else hi = mid;
  }
  return (p < 0.5 ? -1 : 1) * hi;
}

function tost(meanDifference: number, se: number, df: number, options: TostOptions) {
  const [low, high] = options.equivalenceBand ?? [0.45, 0.55];
  const alpha = options.alpha ?? 0.05;
  assert(low >= 0 && low < high && Math.abs(low + high - 1) < 1e-12 && alpha > 0 && alpha < 0.5);
  const halfWidth = (high - low) / 2;
  const margin = se ? studentTQuantile(1 - alpha, df) * se : 0;
  const ci90: Band = [meanDifference - margin, meanDifference + margin];
  // Compare on the score scale so a decimal endpoint like 0.45 stays outside.
  const inside = ci90[0] + 0.5 > low && ci90[1] + 0.5 < high;
  const pLow = se ? 1 - studentTCdf((meanDifference + halfWidth) / se, df) : Number(!inside);
  const pHigh = se ? 1 - studentTCdf((halfWidth - meanDifference) / se, df) : Number(!inside);
  const pValue = Math.max(pLow, pHigh);
  return { meanDifference, meanScore: meanDifference + 0.5, se, df, ci90, pLow, pHigh, pValue, passed: inside && pValue < alpha };
}

export function computePairedTost(pairScores: readonly number[], options: TostOptions = {}) {
  const n = pairScores.length;
  assert(n && pairScores.every(p => p >= 0 && p <= 1 && Number.isFinite(p)), "Invalid pair scores");
  let mean = 0, ss = 0;
  pairScores.forEach((p, i) => {
    const delta = p - 0.5 - mean;
    mean += delta / (i + 1);
    ss += delta * (p - 0.5 - mean);
  });
  const sd = n > 1 ? Math.sqrt(ss / (n - 1)) : 0;
  return { n, sd, ...tost(mean, sd / Math.sqrt(n), n - 1, options) };
}

export function computeWeightedBlendedTost(tierScores: readonly {
  readonly id: string; readonly weight: number; readonly pairScores: readonly number[];
}[], options: TostOptions = {}) {
  assert(Math.abs(tierScores.reduce((s, t) => s + t.weight, 0) - 1) < 1e-10);
  let mean = 0, variance = 0, denominator = 0;
  const perTier = tierScores.map(({ id, weight, pairScores }) => {
    assert(weight > 0);
    const stats = computePairedTost(pairScores, options);
    const v = (weight * stats.se) ** 2;
    variance += v;
    if (v) denominator += v * v / stats.df;
    mean += weight * stats.meanDifference;
    return { id, weight, ...stats };
  });
  const df = denominator ? variance ** 2 / denominator : 0;
  return { ...tost(mean, Math.sqrt(variance), df, options), perTier,
    pooled: computePairedTost(tierScores.flatMap(t => t.pairScores), options) };
}

export interface DifficultyPairing {
  id: string;
  weight: number;
  insurgentTier: AiDifficulty;
  hegemonyTier: AiDifficulty;
}
export interface ArenaConfig {
  benchmarkId: string;
  campaignId: string;
  tier: "province";
  hqMode: string;
  scenarioIds: readonly string[];
  pairedSeeds: number;
  roleSwappedPairs: boolean;
  tostEquivalenceBand: Band;
  tostAlpha: number;
  tostPowerTarget: number;
  minMissionEntropy: number;
  maxSingleMissionShare: number;
  maxStalemateRate: number;
  maxRawAgentFaults: number;
  maxIllegalActions: number;
  expectedTurnBand: Band;
  scenarioExpectedTurnBands?: Record<string, Band>;
  difficultyPairings: readonly DifficultyPairing[];
  ladderPairings: readonly { higherTier: AiDifficulty; lowerTier: AiDifficulty }[];
  personalitySweeps: { insurgent: readonly AiPersonality[]; hegemony: readonly AiPersonality[]; crossProduct: boolean };
  exploiterChecks: { veteranMaxExploitWinRate: number; expertMaxExploitWinRate: number; profiles: readonly Exploit[] };
  missionDiversitySpec: { categoryCount: number; personality: AiPersonality; countingUnit: "accepted_mission_groups";
    readonly [key: string]: unknown };
}

export function defaultConfig(campaignId: string, scenarioId: string, pairedSeeds = 1300): ArenaConfig {
  return {
    benchmarkId: "province", campaignId, scenarioIds: [scenarioId], tier: "province", hqMode: "relocatable_extension",
    pairedSeeds, roleSwappedPairs: true, tostEquivalenceBand: [0.45, 0.55], tostAlpha: 0.05, tostPowerTarget: 0.9,
    minMissionEntropy: 0.65, maxSingleMissionShare: 0.4, maxStalemateRate: 0.05, maxRawAgentFaults: 0,
    maxIllegalActions: 0, expectedTurnBand: [7, 10],
    difficultyPairings: (["standard", "veteran", "expert"] as const).map((tier, i) => ({
      id: "mirror_" + tier, insurgentTier: tier, hegemonyTier: tier, weight: [0.25, 0.35, 0.4][i]!,
    })),
    ladderPairings: [{ higherTier: "standard", lowerTier: "novice" }, { higherTier: "veteran", lowerTier: "standard" },
      { higherTier: "expert", lowerTier: "veteran" }],
    personalitySweeps: { insurgent: ["shadow_cell", "mass_uprising", "strike_vanguard"],
      hegemony: ["iron_garrison", "hunter_killer", "political_technocrat"], crossProduct: true },
    exploiterChecks: { veteranMaxExploitWinRate: 0.25, expertMaxExploitWinRate: 0.15,
      profiles: ["bait_decoy_spam", "stalling", "reload_probing", "hq_shuffle_loops"] },
    missionDiversitySpec: { categoryCount: 21, personality: "balanced", countingUnit: "accepted_mission_groups" },
  };
}

export function allocateTierSeedPairs(totalPairedSeeds: number, pairings: readonly DifficultyPairing[]) {
  assert(Number.isSafeInteger(totalPairedSeeds) && totalPairedSeeds > 0);
  assert(pairings.every(p => p.weight > 0) && Math.abs(pairings.reduce((s, p) => s + p.weight, 0) - 1) < 1e-10);
  const exact = pairings.map(p => totalPairedSeeds * p.weight);
  const counts = exact.map(Math.floor);
  const order = exact.map((v, i) => ({ i, remainder: v - counts[i]! })).sort((a, b) => b.remainder - a.remainder);
  for (let i = 0, left = totalPairedSeeds - counts.reduce((a, b) => a + b); i < left; i++) counts[order[i]!.i]!++;
  return counts;
}

export function assignMirrorShard(fixtureIndex: number, totalMirrorShards = 8) {
  assert(Number.isSafeInteger(fixtureIndex) && fixtureIndex >= 0 && Number.isSafeInteger(totalMirrorShards) && totalMirrorShards > 0);
  return fixtureIndex % totalMirrorShards + 1;
}

type Kind = "mirror" | "ladder" | "personality" | "exploiter" | "competence";
interface Fixture {
  fixtureIndex: number;
  scenarioId: string;
  id: string;
  a: Contestant;
  b: Contestant;
}
function fixture(config: ArenaConfig, fixtureIndex: number, id: string, a: Omit<Contestant, "id">, b: Omit<Contestant, "id">): Fixture {
  return { fixtureIndex, id, scenarioId: config.scenarioIds[fixtureIndex % config.scenarioIds.length]!,
    a: { ...a, id: id + "/a" }, b: { ...b, id: id + "/b" } };
}

export function getShardPlan(config: ArenaConfig, shardIndex: number, totalShards = 12) {
  assert(totalShards === 12 && Number.isInteger(shardIndex) && shardIndex >= 1 && shardIndex <= totalShards, "Expected shard 1..12");
  const fixtures: Fixture[] = [];
  const kind: Kind = shardIndex <= 8 ? "mirror" : shardIndex === 9 ? "ladder" : shardIndex === 12 ? "exploiter" : "personality";
  const counts = allocateTierSeedPairs(config.pairedSeeds, config.difficultyPairings);
  const mirrorPersonality = config.missionDiversitySpec.personality;
  if (kind === "mirror") {
    let index = 0;
    config.difficultyPairings.forEach((tier, k) => {
      for (let n = 0; n < counts[k]!; n++, index++) {
        if (assignMirrorShard(index) === shardIndex) fixtures.push(fixture(config, index, tier.id,
          { difficulty: tier.insurgentTier, personality: mirrorPersonality },
          { difficulty: tier.hegemonyTier, personality: mirrorPersonality }));
      }
    });
  } else {
    // Each auxiliary cell reuses one mirror shard's worth of common host seeds.
    const size = Math.max(config.scenarioIds.length, Math.ceil(config.pairedSeeds / 8));
    function cell(id: string, a: Omit<Contestant, "id">, b: Omit<Contestant, "id">) {
      for (let i = 0; i < size; i++) fixtures.push(fixture(config, i, id, a, b));
    }
    if (kind === "ladder") {
      for (const { higherTier, lowerTier } of config.ladderPairings)
        cell(higherTier + ">" + lowerTier, { difficulty: higherTier }, { difficulty: lowerTier });
    } else if (kind === "personality") {
      let i = 0;
      for (const ins of config.personalitySweeps.insurgent) for (const heg of config.personalitySweeps.hegemony)
        if (10 + i++ % 2 === shardIndex) cell(ins + "/" + heg, { difficulty: "standard", personality: ins },
          { difficulty: "standard", personality: heg });
    } else {
      for (const policy of config.exploiterChecks.profiles) for (const difficulty of ["veteran", "expert"] as const)
        cell(policy + "/" + difficulty, { difficulty, policy }, { difficulty });
    }
  }
  return { shardIndex, totalShards, kind, fixtures };
}

type Match = Awaited<ReturnType<typeof play>>;
type Pair = Pick<Fixture, "fixtureIndex" | "id" | "scenarioId"> & { games: [Match, Match]; coincidentalTrajectory: boolean };
export interface Artifact {
  config: ArenaConfig;
  suiteSeed: string;
  shardIndex: number;
  kind: Kind;
  pairs: Pair[];
}
async function runPairs(campaign: CampaignPack, suite: string, kind: Kind, fixtures: Fixture[]) {
  const pairs: Pair[] = [];
  for (const { fixtureIndex, id, scenarioId, a, b } of fixtures) {
    const first = await play(campaign, scenarioId, suite, fixtureIndex, a, b);
    // Personality presets belong to the role even when contestant identities swap.
    const second = await play(campaign, scenarioId, suite, fixtureIndex,
      kind === "personality" ? { ...a, id: b.id } : b, kind === "personality" ? { ...b, id: a.id } : a);
    assert(new Set([...first.streams, ...second.streams]).size === 4, "Duplicate paired stream");
    pairs.push({ fixtureIndex, id, scenarioId, games: [first, second],
      coincidentalTrajectory: first.actionDigest === second.actionDigest });
  }
  return pairs;
}

function metrics(pairs: Pair[], categories: number) {
  const games = pairs.flatMap(p => p.games);
  const missions: Counts = {};
  let turns = 0, stalemates = 0, rawAgentFaults = 0, illegalActions = 0, engineFaults = 0;
  const terminalVp = games.flatMap(g => g.insurgentVp === undefined ? [] : [g.insurgentVp]);
  for (const g of games) {
    turns += g.turns;
    stalemates += Number(g.score === 0.5 && !g.failure);
    rawAgentFaults += g.rawAgentFaults;
    illegalActions += g.illegalActions;
    engineFaults += g.engineFaults;
    for (const [key, count] of Object.entries(g.missions)) increment(missions, key, count);
  }
  return { matches: games.length, rawAgentFaults, illegalActions, engineFaults, stalemates, turns,
    meanInsurgentVp: terminalVp.length ? terminalVp.reduce((sum, vp) => sum + vp, 0) / terminalVp.length : null,
    meanTurns: turns / (games.length || 1), stalemateRate: stalemates / (games.length || 1),
    coincidentalTrajectories: pairs.filter(p => p.coincidentalTrajectory).length, missions,
    ...diversity(missions, categories) };
}

function diversity(missions: Counts, categories: number) {
  const total = Object.values(missions).reduce((a, b) => a + b, 0);
  const shares = Object.values(missions).filter(n => n > 0).map(n => n / total);
  return { missionEntropy: shares.reduce((h, p) => h - p * Math.log(p), 0) / Math.log(categories),
    maxSingleMissionShare: Math.max(0, ...shares) };
}

function winRates(pairs: Pair[]) {
  const insurgent = pairs.filter(p => p.games[0].score === 1).length / pairs.length;
  const hegemony = pairs.filter(p => p.games[1].score === 0).length / pairs.length;
  const opposingWins = pairs.filter(p => p.games[0].score === 0).length + pairs.filter(p => p.games[1].score === 1).length;
  return { insurgent, hegemony, overall: (insurgent + hegemony) / 2, opposing: opposingWins / (2 * pairs.length),
    insurgentMirror: pairs.flatMap(p => p.games).filter(g => g.score === 1).length / (2 * pairs.length) };
}

export async function runCompetence(campaign: CampaignPack, config: ArenaConfig, suiteSeed = "arena") {
  const fixtures: Fixture[] = [];
  for (const policy of ["uniform", "aggressive", "mirror"] as const) {
    for (let i = 0; i < config.pairedSeeds; i++)
      fixtures.push(fixture(config, i, policy, { difficulty: "standard" },
        policy === "mirror" ? { difficulty: "standard" } : { difficulty: "standard", policy }));
  }
  const pairs = await runPairs(campaign, suiteSeed, "competence", fixtures);
  const summary = metrics(pairs, config.missionDiversitySpec.categoryCount);
  const rates = (id: string) => winRates(pairs.filter(p => p.id === id));
  const uniform = rates("uniform"), aggressive = rates("aggressive"), mirror = rates("mirror").insurgentMirror;
  const passed = [uniform, aggressive].every(r => r.insurgent >= 0.75 && r.hegemony >= 0.75) &&
    mirror >= 0.3 && mirror <= 0.7 && !summary.rawAgentFaults && !summary.illegalActions && !summary.engineFaults;
  return { mode: "competence", config, suiteSeed, ...summary, uniform, aggressive, mirror, passed, pairs };
}

export async function runShard(campaign: CampaignPack, config: ArenaConfig, shardIndex: number, suiteSeed = "arena") {
  const { kind, fixtures } = getShardPlan(config, shardIndex);
  const pairs = await runPairs(campaign, suiteSeed, kind, fixtures);
  return { config, suiteSeed, shardIndex, kind, pairs, ...metrics(pairs, config.missionDiversitySpec.categoryCount) };
}

function validateConfig(config: ArenaConfig) {
  assert(config.tier === "province" && config.roleSwappedPairs === true && config.scenarioIds.length &&
    new Set(config.scenarioIds).size === config.scenarioIds.length && config.personalitySweeps.crossProduct &&
    config.missionDiversitySpec.countingUnit === "accepted_mission_groups" && config.missionDiversitySpec.categoryCount > 1 &&
    config.tostPowerTarget > 0 && config.tostPowerTarget < 1, "Invalid Province benchmark");
  assert(new Set(config.difficultyPairings.map(t => t.id)).size === config.difficultyPairings.length, "Duplicate tier");
  allocateTierSeedPairs(config.pairedSeeds, config.difficultyPairings);
}

function validatePair(pair: Pair, suiteSeed: string, fixture: Fixture) {
  assert(pair.games.length === 2, "Expected two games");
  for (const [index, g] of pair.games.entries()) {
    const [ins, heg] = index ? [fixture.b, fixture.a] : [fixture.a, fixture.b];
    assert.deepEqual(g.streams, [
      deriveSeedString(suiteSeed, "agent", ins.id, pair.fixtureIndex, "insurgent"),
      deriveSeedString(suiteSeed, "agent", heg.id, pair.fixtureIndex, "hegemony"),
    ], "Incorrect stream assignment");
    assert(g.matchSeed === deriveSeed(suiteSeed, "match", pair.fixtureIndex) && [0, 0.5, 1].includes(g.score) &&
      [g.rawAgentFaults, g.illegalActions, g.engineFaults, g.turns, ...Object.values(g.missions)]
        .every(n => Number.isSafeInteger(n) && n >= 0), "Invalid match data");
  }
  assert(new Set(pair.games.flatMap(g => g.streams)).size === 4, "Duplicate stream");
}

export function aggregateArtifacts(artifacts: readonly Artifact[], config = artifacts[0]?.config) {
  assert(config && artifacts.length, "No artifacts");
  validateConfig(config);
  const suiteSeed = artifacts[0]!.suiteSeed;
  const mirror: Pair[] = [], auxiliary = new Map<string, Pair[]>();
  const seen = new Set<number>(), shards = new Set<number>();
  for (const artifact of artifacts) {
    const { shardIndex, kind, pairs } = artifact;
    assert(artifact.suiteSeed === suiteSeed && computeCanonicalFingerprint(artifact.config) === computeCanonicalFingerprint(config),
      "Mixed benchmark or suite seed");
    const plan = getShardPlan(config, shardIndex);
    assert(plan.kind === kind && !shards.has(shardIndex), "Duplicate or incorrect shard");
    shards.add(shardIndex);
    const key = (p: Pick<Pair, "id" | "fixtureIndex">) => JSON.stringify([p.id, p.fixtureIndex]);
    const expected = new Map(plan.fixtures.map(f => [key(f), f]));
    for (const pair of pairs) {
      if (kind === "mirror") {
        assert(!seen.has(pair.fixtureIndex), "Duplicate fixtureIndex");
        seen.add(pair.fixtureIndex);
        mirror.push(pair);
      } else {
        const group = auxiliary.get(pair.id) ?? [];
        group.push(pair);
        auxiliary.set(pair.id, group);
      }
      const planned = expected.get(key(pair));
      assert(planned && planned.scenarioId === pair.scenarioId && expected.delete(key(pair)),
        "Tier count, shard or fixture mismatch");
      validatePair(pair, suiteSeed, planned);
    }
    assert(!expected.size, "Missing fixtureIndex or auxiliary cell");
  }
  assert(seen.size === config.pairedSeeds, "Missing mirror fixtureIndex");
  assert(shards.size === 12, "Missing shard");
  mirror.sort((a, b) => a.fixtureIndex - b.fixtureIndex);
  const counts = allocateTierSeedPairs(config.pairedSeeds, config.difficultyPairings);
  const tiers = config.difficultyPairings.map(({ id, weight }, i) => {
    const pairScores = mirror.filter(p => p.id === id).map(p => (p.games[0].score + p.games[1].score) / 2);
    assert(pairScores.length === counts[i] && pairScores.length > 0, "Tier count mismatch");
    return { id, weight, pairScores };
  });
  const tost = computeWeightedBlendedTost(tiers, { equivalenceBand: config.tostEquivalenceBand, alpha: config.tostAlpha });
  const categories = config.missionDiversitySpec.categoryCount;
  const scenarios = config.scenarioIds.map(scenarioId => {
    const subset = mirror.filter(p => p.scenarioId === scenarioId);
    // Weight accepted group totals per pair, retaining the unweighted counts for audit.
    const weighted: Counts = {};
    for (const tier of tiers) {
      const group = subset.filter(p => p.id === tier.id);
      for (const [key, n] of Object.entries(metrics(group, categories).missions))
        increment(weighted, key, tier.weight * n / group.length);
    }
    const m = { ...metrics(subset, categories), ...diversity(weighted, categories) };
    const [min, max] = config.scenarioExpectedTurnBands?.[scenarioId] ?? config.expectedTurnBand;
    return { scenarioId, ...m, passed: m.matches > 0 && m.meanTurns >= min && m.meanTurns <= max &&
      m.missionEntropy >= config.minMissionEntropy && m.maxSingleMissionShare <= config.maxSingleMissionShare &&
      m.stalemateRate <= config.maxStalemateRate };
  });
  const cells = [...auxiliary].map(([id, pairs]) => {
    const rates = winRates(pairs);
    const limits = config.exploiterChecks;
    const passed = id.includes(">") ? rates.overall > rates.opposing :
      id.endsWith("/expert") ? rates.overall <= limits.expertMaxExploitWinRate :
      id.endsWith("/veteran") ? rates.overall <= limits.veteranMaxExploitWinRate : true;
    return { id, ...rates, ...metrics(pairs, categories), passed };
  });
  const summary = metrics([...mirror, ...[...auxiliary.values()].flat()], categories);
  const passed = !summary.engineFaults && summary.rawAgentFaults <= config.maxRawAgentFaults &&
    summary.illegalActions <= config.maxIllegalActions && scenarios.every(s => s.passed) &&
    cells.every(c => c.passed) && tost.passed;
  return { config, suiteSeed, ...summary, scenarios, cells, tost, passed };
}

function artifactFiles(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() || entry.name.endsWith(".json") ? artifactFiles(join(path, entry.name)) : []);
}

async function main() {
  const string = { type: "string" } as const;
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    campaign: string, config: string, scenario: string, mode: string, "paired-seeds": string,
    shard: string, "suite-seed": string, out: string, aggregate: { ...string, multiple: true }, json: { type: "boolean" },
  } });
  const mode = values.mode ?? "arena";
  assert(mode === "arena" || mode === "competence", "Unknown mode");
  const configured: ArenaConfig | undefined = values.config ? JSON.parse(readFileSync(values.config, "utf8")) : undefined;
  const artifacts: Artifact[] = [...values.aggregate ?? [], ...positionals].flatMap(artifactFiles)
    .map(path => JSON.parse(readFileSync(path, "utf8")));
  assert(values.aggregate || !positionals.length, "Unexpected positional argument");
  const loaded = values.campaign ? loadCampaignPackFromDir(resolve(values.campaign)) : undefined;
  if (loaded && !loaded.ok) throw Error(loaded.errors.join("\n"));
  const base = configured ?? artifacts[0]?.config ?? defaultConfig(loaded?.value.manifest.id ?? "", values.scenario ?? "");
  const config = { ...base, pairedSeeds: Number(values["paired-seeds"] ?? (mode === "competence" ? 200 : base.pairedSeeds)),
    scenarioIds: values.scenario ? [values.scenario] : base.scenarioIds };
  validateConfig(config);
  const suite = values["suite-seed"] ?? artifacts[0]?.suiteSeed ?? "arena";
  async function run() {
    if (values.aggregate) {
      assert(artifacts.every(a => a.suiteSeed === suite), "Suite seed mismatch");
      return aggregateArtifacts(artifacts, config);
    }
    assert(loaded?.ok && loaded.value.manifest.id === config.campaignId, "Supply matching --campaign");
    const campaign = loaded.value;
    for (const id of config.scenarioIds) {
      const scenario = campaign.scenarios.find(s => s.id === id);
      assert(scenario?.ruleset.tier === "province" && compileRuleset(scenario.ruleset).hqMode === config.hqMode,
        "Expected matching Province scenario and HQ mode: " + id);
    }
    if (mode === "competence") return runCompetence(campaign, config, suite);
    const shard = values.shard ?? process.env["STARCELL_ARENA_SHARD"];
    if (shard) {
      assert(/^([1-9]|1[012])\/12$/.test(shard), "Expected --shard i/12");
      return runShard(campaign, config, Number(shard.split("/")[0]), suite);
    }
    const all = [];
    for (let i = 1; i <= 12; i++) all.push(await runShard(campaign, config, i, suite));
    return aggregateArtifacts(all, config);
  }
  const report = await run();
  const json = JSON.stringify(report, null, values.json ? undefined : 2);
  if (values.out) {
    mkdirSync(dirname(values.out), { recursive: true });
    writeFileSync(values.out, json + "\n");
  }
  if (values.json || !values.out) console.log(json);
  if ("passed" in report && !report.passed) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
