/**
 * Native V2 dual-side Province heuristic & bounded determinized lookahead agent
 * (`ProvinceHeuristicAgentV2`).
 *
 * Strictly headless, deterministic, and browser/worker-safe:
 * - Zero `node:*`, zero DOM/React, zero authoritative `GameState`/`LocalGameHost`/host-RNG imports.
 * - Consumes strictly `ObservedStateV2`, `PublicRules`, `DecisionRequest`,
 *   `ProvinceBeliefTracker`, `ConcealedStackBeliefTracker`, `WorkBudget`, `AbortSignalLike`,
 *   and optional injected forward-model hooks (`determinize`, `step`, `buildLegalActionSpace`).
 * - Deterministic `snapshot()` / `restore()` within `<= 4,096 B` `agentContinuation` budget,
 *   guaranteeing `continuousPlay === snapshotPlusTail === fullRebuild` (`foldAgentHistory`).
 * - Twin-world invariant: depends solely on viewer-authorized `ObservedStateV2`, `ObservationEvent`s,
 *   and `PublicRules` (zero hidden-state access, zero lexical sorting on generated runtime IDs).
 */

import type { ActionPayload } from "../core/actions.js";
import type { AiPersonalityPreset } from "../core/campaign.js";
import { deepCloneJson } from "../core/canonical.js";
import type { PublicCatalog } from "../core/catalog.js";
import type { EnvironId, MissionCode, PlanetId, Role } from "../core/ids.js";
import type {
  ObservationBatch,
  ObservationEvent,
  ObservedEnvironV2,
  ObservedPlanetV2,
  ObservedStateV2,
} from "../core/observation.js";
import type { ObservedState } from "../core/projection/types.js";
import { resolveEffectiveUnitTemplate } from "../core/unit-resolve.js";
import { RngChanceSource } from "../rules/forward-model/chance.js";
import type {
  AgentRng,
  BeliefParticle,
  ChanceSource,
  ForwardStepResult,
  LegalActionSpace,
  PublicRules,
  SimState,
} from "../rules/forward-model/types.js";
import type { CourierEvent } from "../rules/queries/hq-facts.js";
import { ConcealedStackBeliefTracker } from "./belief.js";
import {
  buildProvinceCatalogIndex,
  PROVINCE_HQ_BELIEF_CONTINUATION_BUDGET_BYTES,
  PROVINCE_HQ_NULL_ORDINAL,
  ProvinceBeliefTracker,
  type ProvinceHqPosteriorEntry,
  type ProvinceHqTreasuryEntry,
} from "./province-belief.js";
import { hashCanonicalSha256 } from "./v2/rng.js";
import type {
  AgentDecisionContext,
  AgentSnapshot,
  AiProfileConfig,
  DecisionRecord,
  DecisionRequest,
  DecisionResult,
  ObserveContext,
  PlayerAgentV2,
  RoleSetup,
} from "./v2/types.js";

export type ProvinceAgentDifficulty = "novice" | "standard" | "veteran" | "expert";
export type ProvinceAgentPersonality = AiPersonalityPreset | "balanced";

export const PROVINCE_AGENT_V2_VERSION = "province-heuristic-v2";
export const PROVINCE_AGENT_CONTINUATION_BUDGET_BYTES =
  PROVINCE_HQ_BELIEF_CONTINUATION_BUDGET_BYTES; // 4,096 B
const PROVINCE_AGENT_CONTINUATION_FORMAT_VERSION = 1;
const PROVINCE_AGENT_FIXED_HEADER_BYTES = 118;

const DIFFICULTY_LIST: readonly ProvinceAgentDifficulty[] = [
  "novice",
  "standard",
  "veteran",
  "expert",
];

const PERSONALITY_LIST: readonly ProvinceAgentPersonality[] = [
  "balanced",
  "iron_garrison",
  "hunter_killer",
  "political_technocrat",
  "shadow_cell",
  "mass_uprising",
  "strike_vanguard",
];

/**
 * Optional forward-model hooks for bounded multi-world lookahead.
 * Typed strictly via `engine/rules/forward-model/types.ts` so `engine/ai/**` and
 * `engine/ai/worker-entry.ts` retain zero forbidden transitive edges.
 */
export interface ProvinceForwardModelHooks {
  readonly determinize: (
    obs: ObservedStateV2,
    rules: PublicRules,
    particle: BeliefParticle,
    rng: AgentRng,
  ) => SimState;
  readonly step: (
    state: SimState,
    action: ActionPayload,
    chance: ChanceSource,
  ) => ForwardStepResult<SimState>;
  readonly buildLegalActionSpace?: (
    obs: ObservedStateV2,
    rules: PublicRules,
  ) => LegalActionSpace;
}

export interface ProvinceHeuristicAgentV2Options {
  readonly id?: string;
  readonly role: Role;
  readonly difficulty?: ProvinceAgentDifficulty;
  readonly personality?: ProvinceAgentPersonality;
  readonly agentSeed?: string;
  readonly maxEnumerateCandidates?: number;
  readonly forwardModel?: ProvinceForwardModelHooks;
}

interface ProvinceDoctrineWeights {
  readonly rebellionWeight: number;
  readonly controlWeight: number;
  readonly militaryWeight: number;
  readonly spaceWeight: number;
  readonly hqHuntWeight: number;
  readonly hqSafetyWeight: number;
  readonly economyWeight: number;
  readonly searchWeight: number;
  readonly captureWeight: number;
  readonly preservationWeight: number;
  readonly missionBase: Readonly<Partial<Record<MissionCode, number>>>;
}

const INSURGENT_PROVINCE_WEIGHTS: ProvinceDoctrineWeights = {
  rebellionWeight: 36,
  controlWeight: 26,
  militaryWeight: 12,
  spaceWeight: 14,
  hqHuntWeight: 0,
  hqSafetyWeight: 34,
  economyWeight: 16,
  searchWeight: 8,
  captureWeight: 8,
  preservationWeight: 16,
  missionBase: {
    R: 36,
    D: 24,
    C: 20,
    E: 24,
    J: 22,
    S: 15,
    T: 14,
    I: 12,
    F: 12,
    A: 12,
    B: 10,
    G: 11,
    P: 9,
  },
};

const HEGEMONY_PROVINCE_WEIGHTS: ProvinceDoctrineWeights = {
  rebellionWeight: 34,
  controlWeight: 28,
  militaryWeight: 18,
  spaceWeight: 18,
  hqHuntWeight: 42,
  hqSafetyWeight: 0,
  economyWeight: 16,
  searchWeight: 22,
  captureWeight: 16,
  preservationWeight: 11,
  missionBase: {
    R: 34,
    D: 22,
    C: 18,
    E: 20,
    J: 18,
    A: 18,
    I: 14,
    S: 13,
    F: 11,
    G: 10,
  },
};

function computeDoctrineWeights(
  role: Role,
  difficulty: ProvinceAgentDifficulty,
  personality: ProvinceAgentPersonality,
): { readonly weights: ProvinceDoctrineWeights; readonly noise: number } {
  const base = role === "insurgent" ? INSURGENT_PROVINCE_WEIGHTS : HEGEMONY_PROVINCE_WEIGHTS;
  let scale = 1.0;
  let noise = 1.25;
  switch (difficulty) {
    case "novice":
      scale = 0.55;
      noise = 12.0;
      break;
    case "standard":
      scale = 1.0;
      noise = 1.25;
      break;
    case "veteran":
      scale = 1.15;
      noise = 0.12;
      break;
    case "expert":
      scale = 1.25;
      noise = 0;
      break;
  }

  let rebellionWeight = base.rebellionWeight * scale;
  let controlWeight = base.controlWeight * scale;
  let militaryWeight = base.militaryWeight * scale;
  let spaceWeight = base.spaceWeight * scale;
  let hqHuntWeight = base.hqHuntWeight * scale;
  let hqSafetyWeight = base.hqSafetyWeight * scale;
  let economyWeight = base.economyWeight * scale;
  let searchWeight = base.searchWeight * scale;
  let captureWeight = base.captureWeight * scale;
  let preservationWeight = base.preservationWeight * scale;
  const missionBase: Partial<Record<MissionCode, number>> = {};
  for (const [k, v] of Object.entries(base.missionBase)) {
    if (typeof v === "number") {
      missionBase[k as MissionCode] = v * scale;
    }
  }

  switch (personality) {
    case "iron_garrison":
      controlWeight *= 1.4;
      militaryWeight *= 1.35;
      spaceWeight *= 1.25;
      economyWeight *= 1.2;
      break;
    case "hunter_killer":
      hqHuntWeight *= 1.45;
      searchWeight *= 1.5;
      captureWeight *= 1.45;
      if (missionBase.A !== undefined) missionBase.A *= 1.4;
      break;
    case "political_technocrat":
      rebellionWeight *= 1.35;
      controlWeight *= 1.3;
      if (missionBase.D !== undefined) missionBase.D *= 1.35;
      if (missionBase.R !== undefined) missionBase.R *= 1.3;
      break;
    case "shadow_cell":
      hqSafetyWeight *= 1.5;
      preservationWeight *= 1.45;
      break;
    case "mass_uprising":
      rebellionWeight *= 1.45;
      if (missionBase.R !== undefined) missionBase.R *= 1.35;
      if (missionBase.D !== undefined) missionBase.D *= 1.35;
      if (missionBase.C !== undefined) missionBase.C *= 1.3;
      break;
    case "strike_vanguard":
      militaryWeight *= 1.4;
      spaceWeight *= 1.4;
      captureWeight *= 1.35;
      if (missionBase.S !== undefined) missionBase.S *= 1.4;
      if (missionBase.T !== undefined) missionBase.T *= 1.35;
      break;
    case "balanced":
    default:
      break;
  }

  return {
    weights: {
      rebellionWeight,
      controlWeight,
      militaryWeight,
      spaceWeight,
      hqHuntWeight,
      hqSafetyWeight,
      economyWeight,
      searchWeight,
      captureWeight,
      preservationWeight,
      missionBase,
    },
    noise,
  };
}

// ---------------------------------------------------------------------------
// Hex / Binary Helpers (pure ES2023, zero Node/DOM globals)
// ---------------------------------------------------------------------------

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) {
    throw new RangeError("Invalid hex string length.");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (!Number.isFinite(byte)) {
      throw new RangeError("Invalid hex byte.");
    }
    out[i] = byte & 0xff;
  }
  return out;
}

function writeFixedHash32(target: Uint8Array, offset: number, hexHash: string | null): void {
  target.fill(0, offset, offset + 32);
  if (hexHash === null || hexHash.length === 0) {
    return;
  }
  const normalized = hexHash.length === 64 ? hexHash : hashCanonicalSha256(hexHash);
  const bytes = hexToBytes(normalized);
  target.set(bytes.subarray(0, 32), offset);
}

function readFixedHash32(source: Uint8Array, offset: number): string {
  return bytesToHex(source.subarray(offset, offset + 32));
}

interface RouteLocation {
  readonly environId?: string;
  readonly planetId?: string;
  readonly destination?: RouteLocation;
}

function routePlanet(obs: ObservedStateV2, location?: RouteLocation): ObservedPlanetV2 | null {
  const end = location?.destination ?? location;
  if (end?.environId) return findObservedEnvironV2(obs, end.environId)?.planet ?? null;
  return end?.planetId ? findObservedPlanetV2(obs, end.planetId) : null;
}

function missionFit(
  role: Role, code: MissionCode, planet: ObservedPlanetV2, env: ObservedEnvironV2,
  hasIntel: boolean, needsPossession: boolean,
): number {
  const loyalty = planet.loyalty ?? 0;
  const rebellion = planet.controlState === "rebellion";
  const hostile = env.military.some(m => m.role !== role);
  if (code === "I") return hasIntel ? -50 : 18;
  if (code === "E") return 18;
  if (role === "insurgent") {
    switch (code) {
      case "C": return rebellion ? -100 : loyalty <= -2 ? 75 : -12;
      case "D": return loyalty <= -2 ? -100 : loyalty === -1 ? 44 : loyalty === 0 || loyalty === 2 ? 32 : 22;
      case "S":
      case "T": return hostile ? (rebellion ? 70 : 34) : 0;
      case "B": return !env.military.length && !env.hasInsurgentCamp ? 24 : -12;
      case "P": return needsPossession ? 20 : -6;
    }
  } else {
    switch (code) {
      case "D": return rebellion ? 64 : loyalty <= -2 ? 54 : loyalty < 0 ? 38 : loyalty >= 2 ? -70 : 8;
      case "S":
      case "A": return hostile || env.operatives.some(o => o.role !== role) ? 42 : 0;
      case "F": return env.hasInsurgentCamp ? 48 : 0;
    }
  }
  return 0;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((v): v is string => typeof v === "string");
}

function isPassActionPayload(action: ActionPayload): boolean {
  const d = action.data as Readonly<Record<string, unknown>>;
  return (
    d["pass"] === true ||
    d["done"] === true ||
    d["declare"] === false ||
    d["engage"] === false ||
    d["attack"] === false ||
    d["fire"] === false ||
    d["intercept"] === false ||
    d["relocate"] === false ||
    d["sweep"] === false ||
    d["choice"] === "pass" ||
    d["choice"] === "stop" ||
    d["action"] === "pass" ||
    d["action"] === "stop" ||
    d["action"] === "none" ||
    d["decision"] === "stop" ||
    d["decision"] === "pass" ||
    (Array.isArray(d["assignments"]) && d["assignments"].length === 0) ||
    (Array.isArray(d["purchases"]) && d["purchases"].length === 0)
  );
}

function toCompatObservedForConcealedBelief(obs: ObservedStateV2): ObservedState {
  return {
    viewerRole: obs.viewerRole,
    campaignId: obs.campaignId,
    scenarioId: obs.scenarioId,
    revision: obs.obsSeq,
    viewRevision: obs.obsSeq,
    turn: obs.turn,
    phase: obs.phase,
    pendingDecisions: [],
    knownSecretBaseLocationId: null,
    secretBaseRevealed: false,
    actionCount: obs.obsSeq,
    turnContext: {
      turn: obs.turn,
      turnLimit: obs.turnLimit,
      activeTurnRole: obs.activeTurnRole,
      phase: obs.phase,
      intelObjective: {
        insurgent: obs.intelObjective.insurgent,
        hegemony: obs.intelObjective.hegemony,
      },
    },
    planets: obs.planets.map((p) => ({
      id: p.id,
      controlState: p.controlState as ObservedState["planets"] extends readonly (infer P)[]
        ? P extends { controlState: infer C }
          ? C
          : never
        : never,
      actualController: p.actualController as ObservedState["planets"] extends readonly (infer P)[]
        ? P extends { actualController: infer A }
          ? A
          : never
        : never,
      loyalty: p.loyalty as ObservedState["planets"] extends readonly (infer P)[]
        ? P extends { loyalty: infer L }
          ? L
          : never
        : never,
      coupMarker: p.coupMarker,
      pdbLevel: p.pdbLevel as ObservedState["planets"] extends readonly (infer P)[]
        ? P extends { pdbLevel: infer D }
          ? D
          : never
        : never,
      pdbStatus: p.pdbStatus as ObservedState["planets"] extends readonly (infer P)[]
        ? P extends { pdbStatus: infer S }
          ? S
          : never
        : never,
      popularSurgeEnvironId: p.popularSurgeEnvironId,
      environs: p.environs.map((e) => ({
        id: e.id,
        planetId: e.planetId,
        military: e.military.map((m) =>
          m.kind === "revealed_unit"
            ? {
                kind: "revealed_unit" as const,
                unitId: m.unitId,
                templateId: m.templateId,
                role: m.role,
                environCombat: m.environCombat,
                mobile: m.mobile,
              }
            : {
                kind: "concealed_stack" as const,
                role: m.role,
                environId: m.environId,
                count: m.count,
              },
        ),
        operatives: deepCloneJson(e.operatives),
        missionGroups: deepCloneJson(e.missionGroups),
        hasInsurgentCamp: e.hasInsurgentCamp,
        reactionStatus: e.reactionStatus,
      })),
    })),
  };
}

/**
 * Pure read-only particle sampling from a posterior snapshot without mutating the tracker.
 */
function sampleParticleReadOnly(
  posterior: readonly ProvinceHqPosteriorEntry[],
  treasury: readonly ProvinceHqTreasuryEntry[],
  catalog: PublicCatalog,
  rng: AgentRng,
): BeliefParticle {
  if (posterior.length === 0) {
    return {
      hqLocationEnvironId: null,
      hqLocationPlanetId: null,
      hqRevealed: false,
      hqInTransitDestinationEnvironId: null,
      hqInTransitDestinationPlanetId: null,
      hqCooldownRemainingPlayerTurns: 0,
      unobservedRelocationDebits: 0,
    };
  }
  const index = buildProvinceCatalogIndex(catalog);
  let totalWeight = 0;
  for (const e of posterior) {
    totalWeight += e.weight;
  }
  const ticket = rng.nextInt(Math.max(1, totalWeight));
  let acc = 0;
  let chosen = posterior[posterior.length - 1]!;
  for (const e of posterior) {
    acc += e.weight;
    if (ticket < acc) {
      chosen = e;
      break;
    }
  }
  const loc =
    chosen.environOrdinal === PROVINCE_HQ_NULL_ORDINAL
      ? undefined
      : index.environs[chosen.environOrdinal];
  const dest =
    chosen.inTransitDestOrdinalOrNull === PROVINCE_HQ_NULL_ORDINAL
      ? undefined
      : index.environs[chosen.inTransitDestOrdinalOrNull];
  const tEntry = treasury.find((t) => t.relocationCount === chosen.currentTurnRelocationCount);

  return {
    hqLocationEnvironId: loc?.environId ?? null,
    hqLocationPlanetId: loc?.planetId ?? null,
    hqRevealed: chosen.revealed,
    hqInTransitDestinationEnvironId: dest?.environId ?? null,
    hqInTransitDestinationPlanetId: dest?.planetId ?? null,
    hqCooldownRemainingPlayerTurns: chosen.cooldownHorizonBucket,
    unobservedRelocationDebits: tEntry?.unobservedDebits ?? 0,
  };
}

function findObservedEnvironV2(
  observed: ObservedStateV2,
  environId: EnvironId,
): { readonly planet: ObservedPlanetV2; readonly environ: ObservedEnvironV2 } | null {
  for (const planet of observed.planets) {
    for (const environ of planet.environs) {
      if (environ.id === environId) {
        return { planet, environ };
      }
    }
  }
  return null;
}

function findObservedPlanetV2(
  observed: ObservedStateV2,
  planetId: PlanetId,
): ObservedPlanetV2 | null {
  for (const planet of observed.planets) {
    if (planet.id === planetId) {
      return planet;
    }
  }
  return null;
}

function findCatalogEnvironStats(
  catalog: PublicCatalog,
  environId: EnvironId,
): {
  readonly size: number;
  readonly resourceRating: number;
  readonly coupRating: number;
  readonly hidingCapacity: number;
  readonly searchModifier: number;
  readonly isHqEligible: boolean;
} {
  for (const sys of catalog.systems) {
    for (const p of sys.planets) {
      for (const e of p.environs) {
        if (e.id === environId) {
          const ext = e as unknown as Readonly<Record<string, unknown>>;
          return {
            size: e.size,
            resourceRating: e.resourceRating ?? 1,
            coupRating: e.coupRating ?? 0,
            hidingCapacity: typeof ext["hidingCapacity"] === "number" ? ext["hidingCapacity"] : 2,
            searchModifier: typeof ext["searchModifier"] === "number" ? ext["searchModifier"] : 0,
            isHqEligible: e.isHqEligible !== false,
          };
        }
      }
    }
  }
  return {
    size: 1,
    resourceRating: 1,
    coupRating: 0,
    hidingCapacity: 1,
    searchModifier: 0,
    isHqEligible: true,
  };
}

interface ProvinceAgentInternalState {
  rulesHash: string;
  obsSeq: number;
  beliefDigest: string;
  decisionCount: number;
  strategyCursor: number;
  prngCounter: number;
  lastDecisionActionHash: string | null;
}

/**
 * Dual-side native `PlayerAgentV2` for Tier 2 Province play.
 */
export class ProvinceHeuristicAgentV2 implements PlayerAgentV2 {
  readonly contractVersion = 2 as const;
  readonly id: string;
  readonly role: Role;
  readonly agentVersion = PROVINCE_AGENT_V2_VERSION;

  #difficulty: ProvinceAgentDifficulty;
  readonly #personality: ProvinceAgentPersonality;
  readonly #maxEnumerateCandidates: number;
  readonly #forwardModel: ProvinceForwardModelHooks | undefined;
  readonly #agentSeed: string;

  #publicRules: PublicRules | null = null;
  #provinceBelief: ProvinceBeliefTracker;
  readonly #concealedBelief: ConcealedStackBeliefTracker;
  #state: ProvinceAgentInternalState;

  constructor(options: ProvinceHeuristicAgentV2Options) {
    this.role = options.role;
    this.#difficulty = options.difficulty ?? "standard";
    this.#personality = options.personality ?? "balanced";
    this.id =
      options.id ??
      `province_heuristic_v2_${options.role}_${this.#difficulty}_${this.#personality}`;
    this.#agentSeed = options.agentSeed ?? `${this.id}_seed`;
    this.#maxEnumerateCandidates = Math.max(2, Math.trunc(options.maxEnumerateCandidates ?? 256));
    this.#forwardModel = options.forwardModel;
    this.#provinceBelief = new ProvinceBeliefTracker(this.role, { agentSeed: this.#agentSeed });
    this.#concealedBelief = new ConcealedStackBeliefTracker(this.role);
    this.#state = {
      rulesHash: "",
      obsSeq: -1,
      beliefDigest: hashCanonicalSha256({
        agentVersion: this.agentVersion,
        id: this.id,
        role: this.role,
        difficulty: this.#difficulty,
        personality: this.#personality,
      }),
      decisionCount: 0,
      strategyCursor: 0,
      prngCounter: 0,
      lastDecisionActionHash: null,
    };
  }

  getDifficulty(): ProvinceAgentDifficulty {
    return this.#difficulty;
  }

  getPersonality(): ProvinceAgentPersonality {
    return this.#personality;
  }

  getProvinceBeliefTracker(): ProvinceBeliefTracker {
    return this.#provinceBelief;
  }

  getConcealedStackBeliefTracker(): ConcealedStackBeliefTracker {
    return this.#concealedBelief;
  }

  #computeStateHash(): string {
    const continuationHex = bytesToHex(this.serializeContinuation());
    return hashCanonicalSha256({
      agentVersion: this.agentVersion,
      id: this.id,
      role: this.role,
      difficulty: this.#difficulty,
      personality: this.#personality,
      rulesHash: this.#state.rulesHash,
      obsSeq: this.#state.obsSeq,
      beliefDigest: this.#state.beliefDigest,
      decisionCount: this.#state.decisionCount,
      strategyCursor: this.#state.strategyCursor,
      prngCounter: this.#state.prngCounter,
      lastDecisionActionHash: this.#state.lastDecisionActionHash,
      continuationHex,
    });
  }

  #syncProvinceBeliefIdempotent(observed: ObservedStateV2, catalog: PublicCatalog): void {
    // Owner branch (Insurgent), disabled, or fixed_baseline: ProvinceBeliefTracker.update is exact & idempotent.
    if (
      observed.hq.mode === "disabled" ||
      observed.hq.role === "insurgent" ||
      observed.hq.mode === "fixed_baseline"
    ) {
      this.#provinceBelief.update(observed, catalog);
      return;
    }

    // Hegemony under relocatable_extension: bootstrap if empty, then apply excluded planets
    // and newly confirmed environs strictly idempotently so repeated snapshot syncs never double-boost.
    if (observed.turn > this.#provinceBelief.turn) {
      this.#provinceBelief.onTurnBoundary(observed.turn);
    }
    if (this.#provinceBelief.getPosterior().length === 0) {
      this.#provinceBelief.update(observed, catalog);
      return;
    }

    const index = buildProvinceCatalogIndex(catalog);
    const excludedPlanets = new Set(observed.hq.excludedPlanetIds);
    const excludedEnvOrdinals = new Set<number>();
    for (const env of index.environs) {
      if (excludedPlanets.has(env.planetId) || !env.isHqEligible) {
        excludedEnvOrdinals.add(env.environOrdinal);
      }
    }

    const confirmedOrdinals = new Set<number>();
    for (const fact of observed.hq.immutableFacts) {
      if (fact.kind === "hq_confirmed" && fact.environId !== undefined) {
        const ord = index.environOrdinalById.get(fact.environId);
        if (ord !== undefined) {
          confirmedOrdinals.add(ord);
        }
      }
    }

    const current = this.#provinceBelief.getPosterior();
    let changed = false;
    const filtered: ProvinceHqPosteriorEntry[] = [];
    for (const entry of current) {
      if (
        entry.environOrdinal === PROVINCE_HQ_NULL_ORDINAL ||
        excludedEnvOrdinals.has(entry.environOrdinal)
      ) {
        changed = true;
        continue;
      }
      const isConfirmed = confirmedOrdinals.has(entry.environOrdinal);
      if (isConfirmed && !entry.revealed) {
        changed = true;
        filtered.push({
          ...entry,
          revealed: true,
          weight: entry.weight * 4,
        });
      } else {
        filtered.push(entry);
      }
    }

    if (changed) {
      this.#provinceBelief.setRawPosterior(filtered, { observed, catalog });
    }
  }

  #applySingleEvent(evt: ObservationEvent, ctx: ObserveContext): void {
    if (evt.seq <= this.#state.obsSeq) {
      return;
    }
    // Fork strictly per individual event seq -> guarantees batch-partition invariance.
    const eventRng = ctx.rngForEvent(evt.seq);
    const sampleRoll = eventRng.nextU32();

    if (this.#publicRules !== null) {
      if (evt.turn > this.#provinceBelief.turn) {
        this.#provinceBelief.onTurnBoundary(evt.turn);
      }
      const body = evt.body;
      const courierEvt: CourierEvent = {
        ...(typeof body["transportId"] === "string" ? { transportId: body["transportId"] } : {}),
        ...(typeof body["ownerOperativeId"] === "string" || body["ownerOperativeId"] === null
          ? { ownerOperativeId: body["ownerOperativeId"] as string | null }
          : {}),
        ...(typeof body["zone"] === "string" ? { zone: body["zone"] } : {}),
        ...(typeof body["status"] === "string" ? { status: body["status"] } : {}),
        ...(typeof body["operativeId"] === "string" ? { operativeId: body["operativeId"] } : {}),
        ...(typeof body["damaged"] === "boolean" ? { damaged: body["damaged"] } : {}),
        ...(typeof body["lane"] === "string" ? { lane: body["lane"] } : {}),
      };
      this.#provinceBelief.applyCourierEvent(courierEvt, this.#publicRules.catalog);
      if (evt.kind === "hq.control_checkpoint" || evt.kind === "control_checkpoint.resolved") {
        this.#provinceBelief.onControlCheckpoint(this.#publicRules.catalog);
      }
    }

    this.#state = {
      ...this.#state,
      obsSeq: evt.seq,
      prngCounter: (this.#state.prngCounter + 1) >>> 0,
      beliefDigest: hashCanonicalSha256({
        prev: this.#state.beliefDigest,
        seq: evt.seq,
        kind: evt.kind,
        turn: evt.turn,
        phase: evt.phase,
        sampleRoll,
      }),
    };
  }

  #applyDecisionRecord(rec: DecisionRecord): void {
    const nextCursor = (this.#state.strategyCursor + 1) & 0xffff;
    this.#provinceBelief.setStrategyCursor(nextCursor);
    this.#state = {
      ...this.#state,
      decisionCount: this.#state.decisionCount + 1,
      strategyCursor: nextCursor,
      prngCounter: (this.#state.prngCounter + 1) >>> 0,
      lastDecisionActionHash: hashCanonicalSha256(rec.action),
    };
  }

  init(publicRules: PublicRules, roleSetup: RoleSetup, profile: AiProfileConfig): void {
    this.#publicRules = publicRules;
    this.#difficulty = profile.difficulty;
    this.#provinceBelief = new ProvinceBeliefTracker(roleSetup.role, {
      agentSeed: this.#agentSeed,
    });
    this.#syncProvinceBeliefIdempotent(roleSetup.initialObserved, publicRules.catalog);
    this.#concealedBelief.update(
      toCompatObservedForConcealedBelief(roleSetup.initialObserved),
      publicRules.catalog,
    );
    this.#state = {
      rulesHash: publicRules.rulesHash,
      obsSeq: roleSetup.initialObserved.obsSeq,
      beliefDigest: hashCanonicalSha256({
        agentVersion: this.agentVersion,
        id: this.id,
        role: roleSetup.role,
        difficulty: this.#difficulty,
        personality: this.#personality,
        campaignId: roleSetup.campaignId,
        scenarioId: roleSetup.scenarioId,
        rulesHash: publicRules.rulesHash,
      }),
      decisionCount: 0,
      strategyCursor: 0,
      prngCounter: 0,
      lastDecisionActionHash: null,
    };
  }

  observe(batch: ObservationBatch, ctx: ObserveContext): void {
    const sorted = [...batch.events].sort((a, b) => a.seq - b.seq);
    for (const evt of sorted) {
      this.#applySingleEvent(evt, ctx);
    }
    if (batch.toSeq > this.#state.obsSeq) {
      this.#state = { ...this.#state, obsSeq: batch.toSeq };
    }
    if (batch.snapshot !== undefined && this.#publicRules !== null) {
      this.#syncProvinceBeliefIdempotent(batch.snapshot, this.#publicRules.catalog);
      this.#concealedBelief.update(
        toCompatObservedForConcealedBelief(batch.snapshot),
        this.#publicRules.catalog,
      );
    }
  }

  async decide(request: DecisionRequest, ctx: AgentDecisionContext): Promise<DecisionResult> {
    const catalog = this.#publicRules?.catalog ?? null;
    if (catalog !== null) {
      this.#concealedBelief.update(toCompatObservedForConcealedBelief(request.observed), catalog);
    }

    const limit = Math.min(this.#maxEnumerateCandidates, Math.max(2, ctx.work.maxSearchNodes));
    const candidates = request.legalActions.enumerate(limit);

    if (candidates.length === 0) {
      const sampled = deepCloneJson(request.legalActions.sample(ctx.rng));
      ctx.onBestAction?.(sampled);
      const rec: DecisionRecord = {
        obsSeq: this.#state.obsSeq,
        promptOrdinal: request.promptOrdinal,
        action: sampled,
        workConsumed: 1,
        aborted: ctx.signal.aborted,
        planAfter: null,
      };
      this.#applyDecisionRecord(rec);
      ctx.traceSink?.({
        agentId: this.id,
        role: this.role,
        promptOrdinal: request.promptOrdinal,
        obsSeq: this.#state.obsSeq,
        kind: request.kind,
        selectedAction: sampled,
        workConsumed: 1,
      });
      return { action: sampled, workConsumed: 1, planAfter: null };
    }

    if (candidates.length === 1) {
      const only = deepCloneJson(candidates[0]!);
      ctx.onBestAction?.(only);
      const rec: DecisionRecord = {
        obsSeq: this.#state.obsSeq,
        promptOrdinal: request.promptOrdinal,
        action: only,
        workConsumed: 1,
        aborted: ctx.signal.aborted,
        planAfter: null,
      };
      this.#applyDecisionRecord(rec);
      ctx.traceSink?.({
        agentId: this.id,
        role: this.role,
        promptOrdinal: request.promptOrdinal,
        obsSeq: this.#state.obsSeq,
        kind: request.kind,
        selectedAction: only,
        workConsumed: 1,
      });
      return { action: only, workConsumed: 1, planAfter: null };
    }

    // Immediate safe fallback before any search work (cooperative abort guarantee).
    let bestAction = deepCloneJson(candidates[0]!);
    let bestScore = Number.NEGATIVE_INFINITY;
    ctx.onBestAction?.(bestAction);

    if (ctx.signal.aborted) {
      const rec: DecisionRecord = {
        obsSeq: this.#state.obsSeq,
        promptOrdinal: request.promptOrdinal,
        action: bestAction,
        workConsumed: 1,
        aborted: true,
        planAfter: null,
      };
      this.#applyDecisionRecord(rec);
      return { action: bestAction, workConsumed: 1, planAfter: null };
    }

    const { weights, noise } = computeDoctrineWeights(
      this.role,
      this.#difficulty,
      this.#personality,
    );
    const posteriorWeightByEnviron = this.#buildHqPosteriorMassByEnviron(catalog);
    const scored: { readonly index: number; readonly action: ActionPayload; score: number }[] = [];
    let workConsumed = 0;

    for (let i = 0; i < candidates.length; i += 1) {
      if (ctx.signal.aborted) {
        break;
      }
      const candidate = candidates[i]!;
      let score = this.#scoreCandidate(
        candidate,
        request,
        catalog,
        weights,
        posteriorWeightByEnviron,
      );
      if (noise > 0) {
        score += ctx.rng.nextFloat() * noise;
      }
      workConsumed += 1;
      scored.push({ index: i, action: candidate, score });
      if (score > bestScore) {
        bestScore = score;
        bestAction = deepCloneJson(candidate);
        ctx.onBestAction?.(bestAction);
      }
    }

    // Optional bounded determinized forward-model lookahead when hooks & budget allow.
    if (
      !ctx.signal.aborted &&
      this.#forwardModel !== undefined &&
      this.#publicRules !== null &&
      catalog !== null &&
      ctx.work.maxSearchWorlds > 0 &&
      ctx.work.maxSimSteps > 0 &&
      ctx.work.beamWidth > 1 &&
      scored.length > 1
    ) {
      const beam = [...scored]
        .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index))
        .slice(0, Math.min(ctx.work.beamWidth, scored.length));

      const worldCount = Math.min(ctx.work.maxSearchWorlds, 12);
      const posterior = this.#provinceBelief.getPosterior();
      const treasury = this.#provinceBelief.getCurrentTurnTreasuryByHypothesis();
      const worldRngRoot = ctx.rng.fork("province_worlds");
      const totalLookaheadByIdx = new Map<number, { sum: number; count: number }>();
      let simStepsUsed = 0;

      for (let w = 0; w < worldCount; w += 1) {
        if (ctx.signal.aborted || simStepsUsed >= ctx.work.maxSimSteps) {
          break;
        }
        const worldRng = worldRngRoot.fork(`w_${w}`);
        const particle = sampleParticleReadOnly(posterior, treasury, catalog, worldRng);
        let baseSim: SimState;
        try {
          baseSim = this.#forwardModel.determinize(
            request.observed,
            this.#publicRules,
            particle,
            worldRng.fork("det"),
          );
        } catch {
          continue;
        }

        for (const item of beam) {
          if (ctx.signal.aborted || simStepsUsed >= ctx.work.maxSimSteps) {
            break;
          }
          simStepsUsed += 1;
          workConsumed += 1;
          try {
            const chance = new RngChanceSource(worldRng.fork(`step_${item.index}`));
            const stepped = this.#forwardModel.step(baseSim, item.action, chance);
            const evalVal = this.#evaluateSimState(stepped.state, catalog, weights);
            const prev = totalLookaheadByIdx.get(item.index) ?? { sum: 0, count: 0 };
            totalLookaheadByIdx.set(item.index, {
              sum: prev.sum + evalVal,
              count: prev.count + 1,
            });
          } catch {
            // Forward-model step rejected or not applicable for this synthetic prompt: fall back to 1-ply score.
          }
        }
      }

      if (totalLookaheadByIdx.size > 0) {
        let bestBlended = Number.NEGATIVE_INFINITY;
        for (const item of beam) {
          const stats = totalLookaheadByIdx.get(item.index);
          const blended =
            stats !== undefined && stats.count > 0
              ? item.score * 0.65 + (stats.sum / stats.count) * 0.35
              : item.score;
          if (blended > bestBlended) {
            bestBlended = blended;
            bestAction = deepCloneJson(item.action);
            ctx.onBestAction?.(bestAction);
          }
        }
      }
    }

    workConsumed = Math.max(1, workConsumed);
    const rec: DecisionRecord = {
      obsSeq: this.#state.obsSeq,
      promptOrdinal: request.promptOrdinal,
      action: bestAction,
      workConsumed,
      aborted: ctx.signal.aborted,
      planAfter: null,
    };
    this.#applyDecisionRecord(rec);

    ctx.traceSink?.({
      agentId: this.id,
      role: this.role,
      promptOrdinal: request.promptOrdinal,
      obsSeq: this.#state.obsSeq,
      kind: request.kind,
      selectedAction: bestAction,
      workConsumed,
    });

    return {
      action: bestAction,
      workConsumed,
      planAfter: null,
    };
  }

  /**
   * Serializes the full agent continuation into a compact binary buffer strictly `<= 4,096 B`:
   * - Fixed agent header (118 B): version, role, difficulty, personality, obsSeq, decisionCount,
   *   strategyCursor, prngCounter, rulesHash (32 B), beliefDigest (32 B), lastDecisionActionHash (32 B)
   * - Embedded `ProvinceBeliefTracker` continuation (`<= 2,176 B`)
   * Total: `<= 2,294 B <= 4,096 B`.
   */
  serializeContinuation(): Uint8Array {
    const beliefBytes = this.#provinceBelief.serializeContinuation();
    const diffIdx = Math.max(0, DIFFICULTY_LIST.indexOf(this.#difficulty));
    const persIdx = Math.max(0, PERSONALITY_LIST.indexOf(this.#personality));
    return this.#packContinuationBytes(beliefBytes, diffIdx, persIdx);
  }

  #packContinuationBytes(
    beliefBytes: Uint8Array,
    diffIdx: number,
    persIdx: number,
  ): Uint8Array {
    const headerBytes = PROVINCE_AGENT_FIXED_HEADER_BYTES;
    const totalBytes = headerBytes + beliefBytes.byteLength;
    if (totalBytes > PROVINCE_AGENT_CONTINUATION_BUDGET_BYTES) {
      throw new RangeError(
        `ProvinceHeuristicAgentV2 continuation (${totalBytes} B) exceeds ${PROVINCE_AGENT_CONTINUATION_BUDGET_BYTES} B budget.`,
      );
    }
    const out = new Uint8Array(totalBytes);
    const view = new DataView(out.buffer);
    out[0] = PROVINCE_AGENT_CONTINUATION_FORMAT_VERSION;
    out[1] = this.role === "hegemony" ? 1 : 0;
    out[2] = diffIdx & 0xff;
    out[3] = persIdx & 0xff;
    view.setInt32(4, this.#state.obsSeq, false);
    view.setUint32(8, this.#state.decisionCount >>> 0, false);
    view.setUint16(12, this.#state.strategyCursor & 0xffff, false);
    view.setUint32(14, this.#state.prngCounter >>> 0, false);
    out[18] = this.#state.lastDecisionActionHash !== null ? 1 : 0;
    out[19] = 0; // reserved
    view.setUint16(20, beliefBytes.byteLength, false);
    writeFixedHash32(out, 22, this.#state.rulesHash);
    writeFixedHash32(out, 54, this.#state.beliefDigest);
    writeFixedHash32(out, 86, this.#state.lastDecisionActionHash);
    out.set(beliefBytes, headerBytes);
    return out;
  }

  deserializeContinuation(bytes: Uint8Array): void {
    const headerBytes = 118;
    if (bytes.byteLength < headerBytes) {
      throw new RangeError(
        `Truncated ProvinceHeuristicAgentV2 continuation (${bytes.byteLength} B).`,
      );
    }
    if (bytes.byteLength > PROVINCE_AGENT_CONTINUATION_BUDGET_BYTES) {
      throw new RangeError(
        `ProvinceHeuristicAgentV2 continuation (${bytes.byteLength} B) exceeds ${PROVINCE_AGENT_CONTINUATION_BUDGET_BYTES} B budget.`,
      );
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = bytes[0]!;
    if (version !== PROVINCE_AGENT_CONTINUATION_FORMAT_VERSION) {
      throw new RangeError(`Unsupported ProvinceHeuristicAgentV2 continuation version ${version}.`);
    }
    const role: Role = bytes[1] === 1 ? "hegemony" : "insurgent";
    if (role !== this.role) {
      throw new RangeError(
        `Cannot restore "${role}" ProvinceHeuristicAgentV2 continuation into "${this.role}" agent.`,
      );
    }
    const diffIdx = bytes[2]!;
    const obsSeq = view.getInt32(4, false);
    const decisionCount = view.getUint32(8, false);
    const strategyCursor = view.getUint16(12, false);
    const prngCounter = view.getUint32(14, false);
    const hasLastActionHash = bytes[18] === 1;
    const beliefLen = view.getUint16(20, false);

    if (bytes.byteLength !== headerBytes + beliefLen) {
      throw new RangeError(
        `ProvinceHeuristicAgentV2 continuation length mismatch: expected ${headerBytes + beliefLen} B, got ${bytes.byteLength} B.`,
      );
    }

    const rulesHash = readFixedHash32(bytes, 22);
    const beliefDigest = readFixedHash32(bytes, 54);
    const lastDecisionActionHash = hasLastActionHash ? readFixedHash32(bytes, 86) : null;
    const beliefBytes = bytes.subarray(headerBytes, headerBytes + beliefLen);

    this.#provinceBelief.deserializeContinuation(beliefBytes);
    this.#difficulty = DIFFICULTY_LIST[diffIdx] ?? this.#difficulty;
    this.#state = {
      rulesHash: this.#publicRules?.rulesHash ?? rulesHash,
      obsSeq,
      beliefDigest,
      decisionCount,
      strategyCursor,
      prngCounter,
      lastDecisionActionHash,
    };
  }

  getContinuationByteLength(): number {
    return this.serializeContinuation().byteLength;
  }

  snapshot(): AgentSnapshot {
    const continuationBytes = this.serializeContinuation();
    const payload: Readonly<Record<string, unknown>> = deepCloneJson({
      rulesHash: this.#state.rulesHash,
      obsSeq: this.#state.obsSeq,
      difficulty: this.#difficulty,
      personality: this.#personality,
      beliefDigest: this.#state.beliefDigest,
      decisionCount: this.#state.decisionCount,
      strategyCursor: this.#state.strategyCursor,
      prngCounter: this.#state.prngCounter,
      lastDecisionActionHash: this.#state.lastDecisionActionHash,
      continuationHex: bytesToHex(continuationBytes),
      continuationByteLength: continuationBytes.byteLength,
    });
    return {
      agentVersion: this.agentVersion,
      rulesHash: this.#state.rulesHash,
      obsSeq: this.#state.obsSeq,
      stateHash: this.#computeStateHash(),
      payload,
    };
  }

  restore(
    snapshot: AgentSnapshot,
    tail: ObservationBatch,
    tailDecisions: readonly DecisionRecord[],
    ctx: ObserveContext,
  ): void {
    if (snapshot.agentVersion !== this.agentVersion) {
      throw new RangeError(
        `AgentSnapshot version mismatch: expected "${this.agentVersion}", got "${snapshot.agentVersion}".`,
      );
    }
    const p = snapshot.payload;
    if (typeof p["continuationHex"] === "string") {
      this.deserializeContinuation(hexToBytes(p["continuationHex"]));
    }
    // Preserve exact original string fields from snapshot payload (e.g., non-64-char rulesHash).
    this.#state = {
      rulesHash: typeof p["rulesHash"] === "string" ? p["rulesHash"] : snapshot.rulesHash,
      obsSeq: typeof p["obsSeq"] === "number" ? p["obsSeq"] : snapshot.obsSeq,
      beliefDigest: typeof p["beliefDigest"] === "string" ? p["beliefDigest"] : this.#state.beliefDigest,
      decisionCount:
        typeof p["decisionCount"] === "number" ? p["decisionCount"] : this.#state.decisionCount,
      strategyCursor:
        typeof p["strategyCursor"] === "number" ? p["strategyCursor"] : this.#state.strategyCursor,
      prngCounter:
        typeof p["prngCounter"] === "number" ? p["prngCounter"] : this.#state.prngCounter,
      lastDecisionActionHash:
        typeof p["lastDecisionActionHash"] === "string" ? p["lastDecisionActionHash"] : null,
    };
    if (typeof p["difficulty"] === "string" && DIFFICULTY_LIST.includes(p["difficulty"] as ProvinceAgentDifficulty)) {
      this.#difficulty = p["difficulty"] as ProvinceAgentDifficulty;
    }

    const sortedEvents = [...tail.events]
      .filter((e) => e.seq > this.#state.obsSeq)
      .sort((a, b) => a.seq - b.seq);
    const sortedDecisions = [...tailDecisions]
      .filter((d) => d.obsSeq >= this.#state.obsSeq)
      .sort((a, b) => a.obsSeq - b.obsSeq || a.promptOrdinal - b.promptOrdinal);

    let eIdx = 0;
    let dIdx = 0;
    while (eIdx < sortedEvents.length || dIdx < sortedDecisions.length) {
      const nextEvt = sortedEvents[eIdx];
      const nextDec = sortedDecisions[dIdx];
      if (nextEvt !== undefined && (nextDec === undefined || nextEvt.seq <= nextDec.obsSeq)) {
        this.#applySingleEvent(nextEvt, ctx);
        eIdx += 1;
      } else if (nextDec !== undefined) {
        this.#applyDecisionRecord(nextDec);
        dIdx += 1;
      }
    }

    if (tail.toSeq > this.#state.obsSeq) {
      this.#state = { ...this.#state, obsSeq: tail.toSeq };
    }
    if (tail.snapshot !== undefined && this.#publicRules !== null) {
      this.#syncProvinceBeliefIdempotent(tail.snapshot, this.#publicRules.catalog);
      this.#concealedBelief.update(
        toCompatObservedForConcealedBelief(tail.snapshot),
        this.#publicRules.catalog,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Dual-Side Province Evaluation Helpers
  // -------------------------------------------------------------------------

  #buildHqPosteriorMassByEnviron(catalog: PublicCatalog | null): ReadonlyMap<EnvironId, number> {
    const map = new Map<EnvironId, number>();
    if (catalog === null) {
      return map;
    }
    const index = buildProvinceCatalogIndex(catalog);
    const posterior = this.#provinceBelief.getPosterior();
    let totalWeight = 0;
    for (const e of posterior) {
      totalWeight += e.weight;
    }
    if (totalWeight <= 0) {
      return map;
    }
    for (const e of posterior) {
      if (e.environOrdinal === PROVINCE_HQ_NULL_ORDINAL) {
        continue;
      }
      const env = index.environs[e.environOrdinal];
      if (env === undefined) {
        continue;
      }
      map.set(env.environId, (map.get(env.environId) ?? 0) + e.weight / totalWeight);
    }
    return map;
  }

  #estimateEnvironStrengthV2(
    observed: ObservedStateV2,
    environId: EnvironId,
    role: Role,
  ): number {
    const found = findObservedEnvironV2(observed, environId);
    if (found === null) {
      return 0;
    }
    let revealed = 0;
    for (const entry of found.environ.military) {
      if (entry.kind === "revealed_unit" && entry.role === role) {
        revealed += entry.environCombat;
      }
    }
    const concealed =
      role !== this.role
        ? (this.#concealedBelief.estimateStackStrength(environId)?.expectedStrength ?? 0)
        : 0;
    return revealed + concealed;
  }

  #estimateOrbitSpaceStrengthV2(
    observed: ObservedStateV2,
    planetId: PlanetId,
    role: Role,
  ): number {
    const orbit = observed.orbits?.[planetId];
    if (orbit === undefined) {
      return 0;
    }
    let total = 0;
    for (const entry of orbit.military) {
      if (entry.role !== role) {
        continue;
      }
      if (entry.kind === "revealed_unit") {
        total += entry.spaceCombat ?? entry.environCombat;
      } else {
        total += entry.count * 2;
      }
    }
    return total;
  }

  #scorePlanetStrategicUtility(
    planet: ObservedPlanetV2,
    observed: ObservedStateV2,
    catalog: PublicCatalog | null,
    weights: ProvinceDoctrineWeights,
    hqPosteriorByEnviron: ReadonlyMap<EnvironId, number>,
  ): number {
    const loyalty = planet.loyalty ?? 0;
    let score = 0;

    if (this.role === "insurgent") {
      if (planet.controlState === "hegemony_controlled" || planet.controlState === "rebellion_stopped") {
        score += (loyalty <= -2 ? 48 : (2 - loyalty) * 10) + weights.rebellionWeight * 0.5;
      } else if (planet.controlState === "neutral") {
        score += 24 + (2 - loyalty) * 8;
      } else if (planet.controlState === "rebellion") {
        score += 18;
      } else {
        score += 6;
      }
      if (planet.pdbStatus === "down") {
        score += 8;
      } else {
        score += (2 - planet.pdbLevel) * 4;
      }
    } else {
      // Hegemony
      if (planet.controlState === "rebellion" || planet.controlState === "insurgent_controlled") {
        score += 50 + weights.rebellionWeight * 0.6;
      } else {
        score += 16 + (2 - loyalty) * 8;
      }
      let planetHqMass = 0;
      for (const env of planet.environs) {
        planetHqMass += hqPosteriorByEnviron.get(env.id) ?? 0;
      }
      score += planetHqMass * weights.hqHuntWeight * 1.4;
    }

    if (catalog !== null) {
      for (const sys of catalog.systems) {
        const pDef = sys.planets.find((p) => p.id === planet.id);
        if (pDef !== undefined) {
          score += (pDef.forcePointValue ?? 0) * 2;
          if (pDef.isProvincialCapital || pDef.isCentralGovernmentSeat) {
            score += weights.controlWeight * 0.5;
          }
          break;
        }
      }
    }

    const oppRole: Role = this.role === "insurgent" ? "hegemony" : "insurgent";
    const ownSpace = this.#estimateOrbitSpaceStrengthV2(observed, planet.id, this.role);
    const oppSpace = this.#estimateOrbitSpaceStrengthV2(observed, planet.id, oppRole);
    score += (ownSpace - oppSpace) * 0.8;

    return score;
  }

  #scoreCandidate(
    action: ActionPayload,
    request: DecisionRequest,
    catalog: PublicCatalog | null,
    weights: ProvinceDoctrineWeights,
    hqPosteriorByEnviron: ReadonlyMap<EnvironId, number>,
  ): number {
    const obs = request.observed;
    const d = action.data as Readonly<Record<string, unknown>>;
    const oppRole: Role = this.role === "insurgent" ? "hegemony" : "insurgent";
    const environId =
      asString(d["environId"]) ??
      asString(d["destinationEnvironId"]) ??
      asString(d["targetEnvironId"]) ??
      asString(request.context["environId"]);
    const planetId =
      asString(d["planetId"]) ??
      asString(d["destinationPlanetId"]) ??
      asString(d["targetPlanetId"]) ??
      asString(request.context["planetId"]);

    const strategic = (planet: ObservedPlanetV2) =>
      this.#scorePlanetStrategicUtility(planet, obs, catalog, weights, hqPosteriorByEnviron);
    const opportunity = (planet: ObservedPlanetV2, env?: ObservedEnvironV2) => {
      const unrest = (planet.loyalty ?? 0) <= -2;
      const rebellion = planet.controlState === "rebellion";
      const occupied = env && (env.military.some(m => m.role === oppRole) ||
        env.operatives.some(o => o.role === oppRole));
      const hq = env ? (hqPosteriorByEnviron.get(env.id) ?? 0) * weights.hqHuntWeight : 0;
      return strategic(planet) * 0.5 + (rebellion ? 44 : unrest ? 30 : 0) +
        (occupied ? 16 : 0) + hq;
    };
    switch (action.type) {
      // -----------------------------------------------------------------------
      // Tier 2 HQ Decisions
      // -----------------------------------------------------------------------
      case "hq.setupSelect": {
        if (environId === null) {
          return 0;
        }
        const stats = catalog !== null ? findCatalogEnvironStats(catalog, environId) : null;
        const enemyMil = this.#estimateEnvironStrengthV2(obs, environId, oppRole);
        const ownMil = this.#estimateEnvironStrengthV2(obs, environId, this.role);
        let score = (stats?.hidingCapacity ?? 2) * 8 - (stats?.searchModifier ?? 0) * 6;
        score += ownMil * 3 - enemyMil * 6;
        if (stats !== null && !stats.isHqEligible) {
          score -= 100;
        }
        return score + weights.hqSafetyWeight * 0.5;
      }

      case "hq.initiateRelocation": {
        const isPass = isPassActionPayload(action);
        const hq = obs.hq;
        const isRevealed = hq.mode !== "disabled" && hq.role === "insurgent" && hq.hqRevealed;
        const curEnvId =
          hq.mode !== "disabled" && hq.role === "insurgent" ? hq.locationEnvironId : null;
        const curEnemyMil = curEnvId !== null ? this.#estimateEnvironStrengthV2(obs, curEnvId, oppRole) : 0;
        const underThreat = isRevealed || curEnemyMil >= 2;

        if (isPass) {
          return underThreat ? -20 : 28;
        }
        const destEnvId = asString(d["destinationEnvironId"]) ?? environId;
        if (destEnvId === null) {
          return underThreat ? 10 : -5;
        }
        const destStats = catalog !== null ? findCatalogEnvironStats(catalog, destEnvId) : null;
        const destEnemy = this.#estimateEnvironStrengthV2(obs, destEnvId, oppRole);
        const destOwn = this.#estimateEnvironStrengthV2(obs, destEnvId, this.role);
        return (
          (underThreat ? weights.hqSafetyWeight : 2) +
          (destStats?.hidingCapacity ?? 2) * (underThreat ? 5 : 2) -
          destEnemy * 8 +
          destOwn * 2
        );
      }

      case "hq.sweep": {
        if (isPassActionPayload(action)) {
          return 0;
        }
        if (environId === null) {
          return 4;
        }
        const hqProb = hqPosteriorByEnviron.get(environId) ?? 0;
        const ownMil = this.#estimateEnvironStrengthV2(obs, environId, this.role);
        const modeBonus = d["mode"] === "military" && ownMil > 0 ? 6 : 3;
        return hqProb * weights.hqHuntWeight * 3 + modeBonus + weights.searchWeight * 0.4;
      }

      // -----------------------------------------------------------------------
      // Tier 2 Economy, PDB & Province Operations
      // -----------------------------------------------------------------------
      case "province.purchaseUnits": {
        if (isPassActionPayload(action)) {
          return -2;
        }
        const purchases = Array.isArray(d["purchases"])
          ? (d["purchases"] as readonly Readonly<Record<string, unknown>>[])
          : null;
        let totalCombat = 0;
        let totalCost = 0;
        if (purchases !== null && catalog !== null) {
          for (const item of purchases) {
            const tid = asString(item["templateId"]) ?? asString(item["unitTemplateId"]);
            const count = asNumber(item["count"]) ?? 1;
            if (tid === null) continue;
            const rawTpl = catalog.units.find((u) => u.id === tid);
            if (rawTpl === undefined) continue;
            const tpl = resolveEffectiveUnitTemplate(rawTpl, "province");
            totalCombat += (tpl.environCombat + (tpl.spaceCombat ?? 0) * 0.8 + (tpl.mobile ? 1 : 0)) * count;
            totalCost += count;
          }
          return totalCombat * (weights.militaryWeight * 0.45) + totalCost * (weights.economyWeight * 0.2);
        }
        const tid = asString(d["templateId"]) ?? asString(d["unitTemplateId"]);
        if (tid !== null && catalog !== null) {
          const rawTpl = catalog.units.find((u) => u.id === tid);
          if (rawTpl !== undefined) {
            const tpl = resolveEffectiveUnitTemplate(rawTpl, "province");
            return (tpl.environCombat + (tpl.spaceCombat ?? 0) * 0.8) * 6 + (tpl.mobile ? 4 : 0);
          }
        }
        return weights.economyWeight * 0.5;
      }

      case "province.upgradePdb": {
        if (isPassActionPayload(action)) {
          return 2;
        }
        if (planetId !== null) {
          const pl = findObservedPlanetV2(obs, planetId);
          if (pl !== null) {
            const strategic = this.#scorePlanetStrategicUtility(
              pl,
              obs,
              catalog,
              weights,
              hqPosteriorByEnviron,
            );
            return weights.controlWeight * 0.6 + strategic * 0.25 - pl.pdbLevel * 4;
          }
        }
        return weights.controlWeight * 0.5;
      }

      case "province.deployReinforcements": {
        if (isPassActionPayload(action)) return -5;
        const placements = d["placements"] as readonly { unitIds?: string[]; destination?: RouteLocation }[] | undefined;
        let total = 0;
        for (const placement of placements ?? []) {
          const end = placement.destination?.destination ?? placement.destination;
          const planet = routePlanet(obs, end);
          if (!planet) continue;
          const env = planet.environs.find(e => e.id === end?.environId);
          const garrison = planet.environs.reduce((sum, e) =>
            sum + this.#estimateEnvironStrengthV2(obs, e.id, oppRole), 0);
          const contest = this.role === "insurgent" ? 20 / (1 + garrison) : 0;
          total += (placement.unitIds?.length ?? 1) * (10 + opportunity(planet, env) + contest);
        }
        return total;
      }

      case "province.repairPossession": {
        return isPassActionPayload(action) ? 1 : weights.preservationWeight * 0.9;
      }

      case "province.summonSovereign": {
        return isPassActionPayload(action) ? 0 : weights.controlWeight * 1.1;
      }

      case "province.orbitalRescue": {
        return isPassActionPayload(action) ? 0 : weights.preservationWeight * 1.3;
      }

      // -----------------------------------------------------------------------
      // Tier 2 Space, Orbit, Drift & Landings
      // -----------------------------------------------------------------------
      case "space.recoverDrift": {
        return isPassActionPayload(action) ? 0 : weights.spaceWeight * 1.4;
      }

      case "ops.move":
      case "space.move":
      case "space.hyperjump": {
        if (isPassActionPayload(action)) return 0;
        const destination = d["destination"] as RouteLocation | undefined;
        const target = asString(d["destinationEnvironId"]) ?? destination?.environId;
        const site = target && findObservedEnvironV2(obs, target);
        const to = site ? site.planet : routePlanet(obs, destination) ??
          (planetId && findObservedPlanetV2(obs, planetId));
        if (!to) return 1;
        const mover = d["mover"] as { pilotId?: string; unitIds?: string[] } | undefined;
        const origin = asString(d["originEnvironId"]);
        const from = routePlanet(obs, origin ? { environId: origin } : d["origin"] as RouteLocation | undefined)
          ?? obs.planets.find(p => [...p.environs, obs.orbits?.[p.id]].some(stack =>
            stack?.operatives.some(o => o.id === mover?.pilotId) ||
            stack?.military.some(m => m.kind === "revealed_unit" && mover?.unitIds?.includes(m.unitId))));
        const value = opportunity(to, site ? site.environ : undefined);
        const current = from ? opportunity(from) : 0;
        if (action.type === "ops.move" || mover?.pilotId) {
          const covered = to.environs.some(e => e.operatives.some(o => o.role === this.role && o.lane !== "prisoner"));
          const spread = this.role === "insurgent" && !covered && from?.id !== to.id ? 36 : 0;
          return value + spread - current * 0.7 - (site ? 0 : 12);
        }
        return value - current + 1;
      }

      case "space.interceptEntryExit":
      case "space.interceptStationary":
      case "space.declareBattle": {
        const wantsEngage = !isPassActionPayload(action);
        let advantage = 0;
        if (planetId !== null) {
          const ownSpace = this.#estimateOrbitSpaceStrengthV2(obs, planetId, this.role);
          const oppSpace = this.#estimateOrbitSpaceStrengthV2(obs, planetId, oppRole);
          advantage = (ownSpace - oppSpace) * (weights.spaceWeight * 0.45);
        }
        return wantsEngage ? advantage + 4 : -advantage * 0.3 + 1;
      }

      case "space.nameLeader":
      case "combat.nameLeader": {
        const leaderId = asString(d["leaderId"]);
        if (leaderId === null || catalog === null) {
          return 0;
        }
        const charDef = catalog.characters.find((c) => c.id === leaderId);
        if (charDef === undefined) {
          return 0;
        }
        const ext = charDef as unknown as Readonly<Record<string, unknown>>;
        const stat =
          action.type === "space.nameLeader" && typeof ext["spaceLeadership"] === "number"
            ? ext["spaceLeadership"]
            : charDef.leadership;
        return stat * 10 + 2;
      }

      case "space.combatPosture": {
        const posture = asString(d["posture"]) ?? asString(d["choice"]);
        if (planetId !== null) {
          const ownSpace = this.#estimateOrbitSpaceStrengthV2(obs, planetId, this.role);
          const oppSpace = this.#estimateOrbitSpaceStrengthV2(obs, planetId, oppRole);
          if (ownSpace >= oppSpace) {
            return posture === "press" || posture === "engage" || posture === "normal" ? 12 : 4;
          }
          return posture === "break_off" || posture === "evade" ? 12 : 4;
        }
        return 5;
      }

      case "space.allocateLosses":
      case "loss.allocate":
      case "loss.allocateTransit": {
        const unitIds = asStringArray(d["unitIds"]);
        if (unitIds.length === 0 || catalog === null) {
          return 0;
        }
        // Prefer sacrificing lower-value units (avoid losing high spaceCombat/environCombat units).
        let lossCost = 0;
        for (const uid of unitIds) {
          lossCost += this.#lookupUnitLossCost(obs, uid);
        }
        return 50 - lossCost * 4;
      }

      case "space.fleetDetachAttack":
      case "space.rakeFire": {
        return isPassActionPayload(action) ? 1 : weights.spaceWeight * 0.85;
      }

      case "space.loadTransport":
      case "space.unloadTransport":
      case "space.reorganizeOrbit":
      case "space.transferCharacters": {
        return isPassActionPayload(action) ? 2 : 6;
      }

      case "landing.surfaceMove":
      case "landing.blockadeSelect":
      case "landing.determinedAssault": {
        if (isPassActionPayload(action)) {
          return action.type === "landing.determinedAssault" ? 6 : 2;
        }
        if (environId !== null) {
          const ownStr = this.#estimateEnvironStrengthV2(obs, environId, this.role);
          const oppStr = this.#estimateEnvironStrengthV2(obs, environId, oppRole);
          const found = findObservedEnvironV2(obs, environId);
          const planetBonus =
            found !== null
              ? this.#scorePlanetStrategicUtility(
                  found.planet,
                  obs,
                  catalog,
                  weights,
                  hqPosteriorByEnviron,
                ) * 0.35
              : 0;
          if (action.type === "landing.surfaceMove") {
            const ids = asStringArray(d["landingUnitIds"]);
            const incoming = [...obs.planets.flatMap(p => p.environs), ...Object.values(obs.orbits ?? {})]
              .reduce((sum, stack) => sum + stack.military.reduce((n, m) =>
                n + (m.kind === "revealed_unit" && m.role === this.role && ids.includes(m.unitId)
                  ? m.environCombat : 0), 0), 0);
            const ratio = (ownStr + incoming + 1) / (oppStr + 1);
            return planetBonus + weights.militaryWeight * (Math.min(3, ratio) - 1);
          }
          if (action.type === "landing.determinedAssault") {
            return (ownStr - oppStr) * (weights.militaryWeight * 0.6) + planetBonus;
          }
          return planetBonus + (ownStr - oppStr) * 2 + 8;
        }
        return 6;
      }

      // -----------------------------------------------------------------------
      // Shared Tier 1 / Province Tactical Decisions
      // -----------------------------------------------------------------------
      case "turn.heal": {
        return isPassActionPayload(action) ? 0 : weights.preservationWeight;
      }

      case "combat.declare":
      case "rebellion.attack": {
        const wantsAttack = !isPassActionPayload(action);
        let advantage = 0;
        if (environId !== null) {
          const ownStr = this.#estimateEnvironStrengthV2(obs, environId, this.role);
          const oppStr = this.#estimateEnvironStrengthV2(obs, environId, oppRole);
          advantage = (ownStr - oppStr) * (weights.militaryWeight * 0.55);
        }
        if (action.type === "rebellion.attack") {
          advantage += weights.rebellionWeight * 0.35;
        }
        return wantsAttack ? advantage + 3 : -advantage * 0.25;
      }

      case "search.declare": {
        if (isPassActionPayload(action)) {
          return 0;
        }
        const hqBoost =
          this.role === "hegemony" && environId !== null
            ? (hqPosteriorByEnviron.get(environId) ?? 0) * weights.hqHuntWeight
            : 0;
        return weights.searchWeight + hqBoost;
      }

      case "opcombat.engage": {
        if (isPassActionPayload(action)) {
          return 0;
        }
        return 8 + (d["objective"] === "capture" ? weights.captureWeight * 0.5 : 0);
      }

      case "opcombat.resolveDisabled": {
        return d["choice"] === "capture" ? weights.captureWeight : weights.captureWeight * 0.65;
      }

      case "missions.assign": {
        const assignments = d["assignments"] as readonly {
          environId?: string; location?: RouteLocation; missionCode?: MissionCode; memberIds?: readonly string[];
        }[] | undefined;
        let total = 0;
        for (const group of assignments ?? []) {
          const code = group.missionCode;
          if (!code) continue;
          const id = group.environId ?? group.location?.environId ?? environId;
          const site = id && findObservedEnvironV2(obs, id);
          const planet = site ? site.planet : routePlanet(obs, group.location);
          const stack = site ? site.environ : planet && obs.orbits?.[planet.id];
          const mission = catalog?.missions.find(m => m.role === this.role && m.code === code &&
            m.availableTiers.includes("province"));
          const skill = mission?.checkAttribute ?? (code === "D" || code === "E" ? "diplomacy" :
            code === "C" || code === "B" ? "leadership" : code === "A" ? "combat" : "intelligence");
          let team = 0, needsPossession = false;
          for (const member of group.memberIds ?? []) {
            const op = stack?.operatives.find(o => o.id === member);
            const def = catalog?.characters.find(c => c.id === (op?.characterDefId ?? member));
            team += 1 + (def?.[skill] ?? 0);
            if ((op?.possessionCount ?? op?.ownedPossessionIds?.length) === 0) needsPossession = true;
          }
          const fit = site ? missionFit(this.role, code, site.planet, site.environ,
            obs.intelObjective[this.role], needsPossession) : 0;
          total += (weights.missionBase[code] ?? 8) + fit + team + (planet ? strategic(planet) * 0.15 : 0);
        }
        return total;
      }

      case "missions.chooseEnviron": {
        const site = environId && findObservedEnvironV2(obs, environId);
        return site ? opportunity(site.planet, site.environ) : 0;
      }

      case "missions.chooseTarget": {
        const target = asString(d["targetId"]);
        const ids = target ? [target] : asStringArray(d["operativeIds"]);
        let threat = 0;
        for (const stack of [...obs.planets.flatMap(p => p.environs), ...Object.values(obs.orbits ?? {})]) {
          for (const m of stack.military) {
            if (m.role === oppRole && m.kind === "revealed_unit" && ids.includes(m.unitId))
              threat += m.environCombat + (m.spaceCombat ?? 0);
          }
          for (const op of stack.operatives) {
            if (op.role !== oppRole || !ids.includes(op.id)) continue;
            const def = catalog?.characters.find(c => c.id === (op.characterDefId ?? op.id));
            threat += def ? def.combat + def.leadership + def.intelligence + def.diplomacy : 1;
          }
        }
        return threat;
      }

      case "missions.bankOrContinue":
      case "missions.drawOrStop": {
        const draw = obs.missionDraw;
        const groups = obs.planets.flatMap(p => p.environs).flatMap(e => e.missionGroups)
          .filter(g => !g.aborted && g.role === this.role && (!draw || g.environId === draw.environId));
        const groupId = request.context["groupId"] ?? d["groupId"];
        const group = groups.find(g => g.id === groupId);
        const highRisk = draw && draw.drawCount + 1 >= draw.drawLimit;
        const minimum = (code: unknown) => catalog?.missions.find(m => m.role === this.role &&
          m.code === code && m.availableTiers.includes("province"))?.minLetters ?? 1;
        if (action.type === "missions.bankOrContinue") {
          const letters = asNumber(request.context["accumulatedLetters"]) ?? group?.accumulatedLetters;
          const secure = letters === undefined || letters >= minimum(request.context["missionCode"] ?? group?.missionCode);
          return d["decision"] === "bank" ? (secure || highRisk ? 32 : 0) : 12;
        }
        const needed = !groups.length || groups.some(g => g.accumulatedLetters < minimum(g.missionCode));
        return d["decision"] === "draw" ? (needed ? 28 : 4) : highRisk ? 18 : 8;
      }

      case "camp.sweep": {
        return isPassActionPayload(action) ? 0 : weights.controlWeight * 0.75;
      }

      case "rebellion.purchase": {
        const unitTemplates = asStringArray(d["unitTemplateIds"] ?? d["units"]);
        let combatSum = 0;
        if (catalog !== null) {
          for (const tid of unitTemplates) {
            const rawTpl = catalog.units.find((u) => u.id === tid);
            if (rawTpl !== undefined) {
              const tpl = resolveEffectiveUnitTemplate(rawTpl, "province");
              combatSum += tpl.environCombat;
            }
          }
        }
        return combatSum * 8 + unitTemplates.length * 3;
      }

      default: {
        return isPassActionPayload(action) ? 0 : 4;
      }
    }
  }

  #lookupUnitLossCost(obs: ObservedStateV2, unitId: string): number {
    for (const planet of obs.planets) {
      for (const env of planet.environs) {
        for (const m of env.military) {
          if (m.kind === "revealed_unit" && m.unitId === unitId) {
            return m.environCombat + (m.spaceCombat ?? 0) + (m.mobile ? 1 : 0);
          }
        }
      }
    }
    for (const orbit of Object.values(obs.orbits ?? {})) {
      for (const m of orbit.military) {
        if (m.kind === "revealed_unit" && m.unitId === unitId) {
          return (m.spaceCombat ?? m.environCombat) + m.environCombat * 0.5 + 1;
        }
      }
    }
    return 2;
  }

  #evaluateSimState(
    sim: SimState,
    _catalog: PublicCatalog,
    weights: ProvinceDoctrineWeights,
  ): number {
    if (sim.terminalOutcome !== null) {
      if (sim.terminalOutcome.winner === this.role) {
        return 10000;
      }
      if (sim.terminalOutcome.winner !== null) {
        return -10000;
      }
      return 0;
    }

    let score = 0;
    const oppRole: Role = this.role === "insurgent" ? "hegemony" : "insurgent";

    for (const planet of Object.values(sim.planets)) {
      if (planet.controlState === `${this.role}_controlled`) {
        score += weights.controlWeight;
      } else if (planet.controlState === `${oppRole}_controlled`) {
        score -= weights.controlWeight;
      } else if (planet.controlState === "rebellion") {
        score += this.role === "insurgent" ? weights.rebellionWeight * 0.7 : -weights.rebellionWeight * 0.7;
      }
    }

    for (const unit of Object.values(sim.units)) {
      const val = unit.environCombat + (unit.spaceCombat ?? 0) * 0.75;
      score += unit.role === this.role ? val * 2 : -val * 2;
    }

    return score;
  }
}
