import assert from "node:assert/strict";
import test from "node:test";
import {
  createCandidateLegalActionSpace,
  createDecisionContext,
  createObserveContext,
  createProvinceAiAgent,
  createStarSystemAiAgent,
  createWorkerAiRuntime,
  DEFAULT_WORK_BUDGETS,
  foldAgentHistory,
  handleAiWorkerMessage,
  PROVINCE_AGENT_CONTINUATION_BUDGET_BYTES,
  PROVINCE_AGENT_V2_VERSION,
  PROVINCE_AI_DIFFICULTY_REGISTRY,
  PROVINCE_AI_PERSONALITY_REGISTRY,
  PROVINCE_HQ_BELIEF_MAX_ENTRIES,
  PROVINCE_HQ_NULL_ORDINAL,
  ProvinceHeuristicAgentV2,
  resolveProvinceAiProfileConfig,
  type AbortSignalLike,
  type AiDifficulty,
  type AiPersonality,
  type DecisionRecord,
  type DecisionRequest,
  type ProvinceHqPosteriorEntry,
} from "../../engine/ai/index.js";
import type { ActionPayload } from "../../engine/core/actions.js";
import { canonicalStringify } from "../../engine/core/canonical.js";
import type { PublicCatalog } from "../../engine/core/catalog.js";
import type { ObservedState } from "../../engine/core/client.js";
import type { Role } from "../../engine/core/ids.js";
import type { ObservationEvent, ObservedStateV2 } from "../../engine/core/observation.js";
import {
  buildLegalActionSpace,
  determinize,
  step,
} from "../../engine/rules/forward-model/index.js";
import type { PublicRules } from "../../engine/rules/forward-model/types.js";
import { checkBoundaries, isWorkerRoot } from "../../scripts/check-boundaries.js";

function makeSyntheticProvinceCatalog(planetCount = 4, environsPerPlanet = 3): PublicCatalog {
  const planets = [];
  for (let p = 0; p < planetCount; p += 1) {
    const planetId = `planet_${p}`;
    const environs = [];
    for (let e = 0; e < environsPerPlanet; e += 1) {
      environs.push({
        id: `env_${p}_${e}`,
        name: `Environ ${p}-${e}`,
        environType: e % 2 === 0 ? "urban" : "wild",
        size: 3 + (e % 2),
        resourceRating: 2,
        coupRating: e === 0 ? 2 : null,
        hidingCapacity: 2 + e,
        searchModifier: e === 2 ? -1 : 0,
        isHqEligible: true,
      });
    }
    planets.push({
      id: planetId,
      name: `Planet ${p}`,
      planetClass: "standard",
      initialLoyalty: p === 0 ? -2 : p === 1 ? 1 : 0,
      initialControl: p === 0 ? "hegemony_controlled" : p === 1 ? "rebellion" : "neutral",
      initialPdbLevel: p === 0 ? 0 : 1,
      forcePointValue: p === 0 ? 4 : 2,
      isProvincialCapital: p === 0,
      environs,
    });
  }

  return {
    manifest: {
      id: "camp_synthetic_province_w4b4",
      name: "Synthetic Province W4B4",
      version: "0.2.0",
      schemaVersion: "0.2.0",
    },
    scenarioId: "scn_synthetic_province_w4b4",
    scenarioName: "Synthetic Province W4B4",
    turnLimit: 12,
    ruleset: {
      tier: "province",
      hqMode: "relocatable_extension",
      hqConcealmentModifier: 2,
      hqRelocationCooldownPlayerTurns: 4,
      hqRelocationInterruptionCooldownPlayerTurns: 2,
      corrections: {
        officialErrata: true,
        officialFaq: true,
        scannerVsLevel0Mode: "faq_down",
        possessionClassification: "faq",
        detectionDeclineMode: "mandatory_when_eligible",
        sameCardLoyaltyAndRebellion: "strictly_subsequent_draw",
      },
      variantFlags: {
        keepMobileRevealed: false,
        rebellionControlIgnoresPdb: false,
      },
      visibility: {
        possessionCountsVisible: true,
      },
    },
    systems: [
      {
        id: "sys_0",
        name: "System 0",
        planets,
      },
    ],
    speciesProfiles: [],
    creatures: [],
    factions: [
      {
        id: "fac_ins",
        role: "insurgent",
        name: "Insurgent",
        unitPoolLimits: { u_ins_cell: 6, u_ins_corvette: 4 },
        provinceUnitPoolLimits: { u_ins_cell: 6, u_ins_corvette: 4 },
      },
      {
        id: "fac_heg",
        role: "hegemony",
        name: "Hegemony",
        unitPoolLimits: { u_heg_militia: 6, u_heg_line: 6, u_heg_cruiser: 4 },
        provinceUnitPoolLimits: { u_heg_militia: 6, u_heg_line: 6, u_heg_cruiser: 4 },
      },
    ],
    characters: [
      {
        id: "chr_heg_admiral",
        name: "Admiral",
        role: "hegemony",
        combat: 3,
        endurance: 4,
        intelligence: 3,
        diplomacy: 2,
        leadership: 2,
        spaceLeadership: 4,
      },
      {
        id: "chr_heg_captain",
        name: "Captain",
        role: "hegemony",
        combat: 2,
        endurance: 3,
        intelligence: 2,
        diplomacy: 1,
        leadership: 1,
        spaceLeadership: 1,
      },
      {
        id: "chr_ins_commander",
        name: "Commander",
        role: "insurgent",
        combat: 3,
        endurance: 4,
        intelligence: 4,
        diplomacy: 3,
        leadership: 3,
        spaceLeadership: 3,
      },
    ],
    units: [
      {
        id: "u_heg_militia",
        name: "Militia",
        role: "hegemony",
        category: "hegemony_militia",
        environCombat: 1,
        spaceCombat: 0,
        mobile: false,
        hiddenStrength: false,
        forcePointCost: 1,
        availableTiers: ["star_system", "province"],
      },
      {
        id: "u_heg_line",
        name: "Line Regiment",
        role: "hegemony",
        category: "hegemony_mobile",
        environCombat: 3,
        spaceCombat: 2,
        mobile: true,
        hiddenStrength: true,
        forcePointCost: 3,
        availableTiers: ["star_system", "province"],
        provinceOverrides: { environCombat: 4, spaceCombat: 2 },
      },
      {
        id: "u_heg_cruiser",
        name: "Cruiser",
        role: "hegemony",
        category: "hegemony_mobile",
        environCombat: 2,
        spaceCombat: 5,
        mobile: true,
        hiddenStrength: true,
        forcePointCost: 4,
        availableTiers: ["province"],
      },
      {
        id: "u_ins_cell",
        name: "Cell",
        role: "insurgent",
        category: "insurgent_garrison",
        environCombat: 1,
        spaceCombat: 0,
        mobile: false,
        hiddenStrength: false,
        forcePointCost: 1,
        availableTiers: ["star_system", "province"],
      },
      {
        id: "u_ins_corvette",
        name: "Raider Corvette",
        role: "insurgent",
        category: "insurgent_mobile",
        environCombat: 2,
        spaceCombat: 4,
        mobile: true,
        hiddenStrength: true,
        forcePointCost: 3,
        availableTiers: ["province"],
      },
    ],
    missions: [],
    possessions: [],
    transports: [
      { id: "tr_courier_0", name: "Courier 0", role: "insurgent", maneuver: 4, passengers: 2 },
      { id: "tr_courier_1", name: "Courier 1", role: "insurgent", maneuver: 3, passengers: 2 },
    ],
    actionCards: [],
  } as unknown as PublicCatalog;
}

function makePublicRules(catalog: PublicCatalog): PublicRules {
  return {
    rulesHash: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    ruleset: catalog.ruleset,
    catalog,
  };
}

function makeObservedV2(
  catalog: PublicCatalog,
  viewerRole: Role,
  overrides?: Partial<ObservedStateV2>,
): ObservedStateV2 {
  const planets = catalog.systems.flatMap((s) =>
    s.planets.map((p, pIdx) => ({
      id: p.id,
      controlState: pIdx === 0 ? "hegemony_controlled" : pIdx === 1 ? "rebellion" : "hegemony_controlled",
      actualController: pIdx === 0 ? "hegemony" : pIdx === 1 ? "neither" : "hegemony",
      loyalty: pIdx === 0 ? -2 : pIdx === 1 ? 1 : 0,
      coupMarker: false,
      pdbLevel: pIdx === 0 ? 0 : 1,
      pdbStatus: pIdx === 0 ? "down" : "up",
      popularSurgeEnvironId: null,
      environs: p.environs.map((e) => ({
        id: e.id,
        planetId: p.id,
        military: [],
        operatives: [],
        missionGroups: [],
        hasInsurgentCamp: false,
        reactionStatus: "not_eligible" as const,
      })),
    })),
  );

  const orbits: Record<string, {
    readonly planetId: string;
    readonly military: readonly [];
    readonly operatives: readonly [];
    readonly transports: readonly [];
    readonly missionGroups: readonly [];
  }> = {};
  for (const s of catalog.systems) {
    for (const p of s.planets) {
      orbits[p.id] = {
        planetId: p.id,
        military: [],
        operatives: [],
        transports: [],
        missionGroups: [],
      };
    }
  }

  const defaultHq =
    viewerRole === "insurgent"
      ? ({
          mode: "relocatable_extension",
          role: "insurgent",
          locationEnvironId: "env_2_2",
          locationPlanetId: "planet_2",
          hqRevealed: false,
          destroyed: false,
          inTransitDestinationPlanetId: null,
          cooldownRemainingPlayerTurns: 0,
          privateBalance: 12,
          immutableFacts: [],
          excludedPlanetIds: [],
        } as const)
      : ({
          mode: "relocatable_extension",
          role: "hegemony",
          hqExists: true,
          destroyed: false,
          excludedPlanetIds: [],
          immutableFacts: [],
        } as const);

  return {
    viewerRole,
    tier: "province",
    campaignId: catalog.manifest.id,
    scenarioId: catalog.scenarioId,
    obsSeq: 0,
    turn: 1,
    turnLimit: catalog.turnLimit,
    activeTurnRole: viewerRole,
    phase: "opposing_search",
    hasActiveDecision: true,
    intelObjective: { insurgent: false, hegemony: false },
    planets,
    orbits,
    deckSummary: null,
    waitingOn: [],
    hq: defaultHq,
    terminalOutcome: null,
    ...overrides,
  } as ObservedStateV2;
}

// ---------------------------------------------------------------------------
// 1. Dual-side roles across all 4 difficulties and personalities
// ---------------------------------------------------------------------------

async function checkProvinceChoice(
  role: Role, kind: DecisionRequest["kind"], rejected: NonNullable<ActionPayload["data"]>,
  preferred: NonNullable<ActionPayload["data"]>,
) {
  const catalog = makeSyntheticProvinceCatalog();
  const profile = resolveProvinceAiProfileConfig("expert", "balanced");
  const seed = "payload_choice";
  const candidates = [rejected, preferred].map(data => ({ type: kind, data }));
  const choose = async (observed: ObservedStateV2) => {
    const agent = createProvinceAiAgent({ role, difficulty: "expert", personality: "balanced", agentSeed: seed });
    agent.init(makePublicRules(catalog), {
      role, campaignId: catalog.manifest.id, scenarioId: catalog.scenarioId, initialObserved: observed,
    }, profile);
    const result = await agent.decide({
      promptOrdinal: 0, kind, context: {}, deadlinePhase: observed.phase, observed,
      legalActions: createCandidateLegalActionSpace(candidates),
    }, createDecisionContext(seed, observed.obsSeq, 0, profile.budget));
    assert.deepEqual(result.action.data, preferred);
    const continuation = agent.serializeContinuation();
    assert.ok(continuation.length <= 4096);
    return { result, continuation };
  };
  assert.deepEqual(await choose(makeObservedV2(catalog, role)), await choose(makeObservedV2(catalog, role)));
}

test("Province assignments switch from diplomacy to coup at unrest and avoid repeat coups", async () => {
  const mission = (missionCode: string, environId: string) => ({
    assignments: [{ missionCode, environId, memberIds: ["op_1"] }],
  });
  for (const [id, preferred, rejected] of [
    ["env_0_0", "C", "D"], ["env_1_0", "D", "C"], ["env_2_0", "D", "C"],
  ] as const) {
    await checkProvinceChoice("insurgent", "missions.assign", mission(rejected, id), mission(preferred, id));
  }
  await checkProvinceChoice("hegemony", "missions.assign", mission("I", "env_1_0"), mission("D", "env_1_0"));
});

test("Province mission teams favor the stronger diplomat and bank secured letters", async () => {
  const team = (id: string) => ({
    assignments: [{ missionCode: "D", environId: "env_0_0", memberIds: [id] }],
  });
  await checkProvinceChoice("hegemony", "missions.assign", team("chr_heg_captain"), team("chr_heg_admiral"));
  await checkProvinceChoice("insurgent", "missions.bankOrContinue", { decision: "continue" }, { decision: "bank" });
  await checkProvinceChoice("hegemony", "missions.drawOrStop", { decision: "stop" }, { decision: "draw" });
});

test("Province space routes compare the destination to the origin before passing", async () => {
  const orbit = (planetId: string) => ({ kind: "orbit", planetId });
  const route = (from: string, to: string) => ({ origin: orbit(from), destination: orbit(to) });
  await checkProvinceChoice("hegemony", "space.move", { pass: true }, route("planet_2", "planet_1"));
  await checkProvinceChoice("insurgent", "space.move", route("planet_0", "planet_2"), { pass: true });
});

test("Province operative flights prefer an uncovered unrest world across equivalent observations", async () => {
  const flight = (planetId: string, environId: string) => ({
    origin: { kind: "environ", environId: "env_3_0" },
    mover: { kind: "personal_transport", pilotId: "op_1", transportId: "tr_1", passengerIds: [] },
    destination: { kind: "environ", planetId, environId },
  });
  await checkProvinceChoice("insurgent", "ops.move", flight("planet_2", "env_2_0"), flight("planet_0", "env_0_0"));
});

test("Province deployment values each placement including orbit and surface destinations", async () => {
  const deploy = (destination: object) => ({ placements: [
    { unitIds: ["unit_1"], destination: { kind: "orbit", planetId: "planet_3" } },
    { unitIds: ["unit_2"], destination },
  ] });
  for (const role of ["insurgent", "hegemony"] as const) {
    await checkProvinceChoice(role, "province.deployReinforcements",
      deploy({ kind: "orbit", planetId: "planet_2" }), deploy({ kind: "environ", environId: "env_0_0" }));
  }
});

test("ProvinceHeuristicAgentV2 supports both insurgent and hegemony across all 4 difficulties & personalities", async () => {
  const catalog = makeSyntheticProvinceCatalog(3, 2);
  const rules = makePublicRules(catalog);
  const difficulties: readonly AiDifficulty[] = ["novice", "standard", "veteran", "expert"];
  const personalitiesByRole: Readonly<Record<Role, readonly AiPersonality[]>> = {
    hegemony: ["balanced", "iron_garrison", "hunter_killer", "political_technocrat"],
    insurgent: ["balanced", "shadow_cell", "mass_uprising", "strike_vanguard"],
  };

  for (const d of difficulties) {
    assert.equal(PROVINCE_AI_DIFFICULTY_REGISTRY[d].id, d);
  }
  for (const p of Object.keys(PROVINCE_AI_PERSONALITY_REGISTRY) as AiPersonality[]) {
    assert.equal(PROVINCE_AI_PERSONALITY_REGISTRY[p].id, p);
  }

  for (const role of ["insurgent", "hegemony"] as const) {
    for (const difficulty of difficulties) {
      for (const personality of personalitiesByRole[role]) {
        const agent = createProvinceAiAgent({
          role,
          difficulty,
          personality,
          agentSeed: `seed_${role}_${difficulty}_${personality}`,
        });
        assert.equal(agent.contractVersion, 2);
        assert.equal(agent.agentVersion, PROVINCE_AGENT_V2_VERSION);
        assert.equal(agent.getDifficulty(), difficulty);
        assert.equal(agent.getPersonality(), personality);

        const obs = makeObservedV2(catalog, role);
        const profile = resolveProvinceAiProfileConfig(difficulty, personality);
        agent.init(
          rules,
          {
            role,
            campaignId: catalog.manifest.id,
            scenarioId: catalog.scenarioId,
            initialObserved: obs,
          },
          profile,
        );

        const candidates: ActionPayload[] =
          role === "hegemony"
            ? [
                { type: "hq.sweep", data: { pass: true } },
                { type: "hq.sweep", data: { environId: "env_0_0", mode: "military" } },
                { type: "hq.sweep", data: { environId: "env_1_1", mode: "character" } },
              ]
            : [
                { type: "hq.setupSelect", data: { environId: "env_0_0" } },
                { type: "hq.setupSelect", data: { environId: "env_2_1" } },
              ];

        const legal = createCandidateLegalActionSpace(candidates);
        const res = await agent.decide(
          {
            promptOrdinal: 0,
            kind: role === "hegemony" ? "hq.sweep" : "hq.setupSelect",
            deadlinePhase: role === "hegemony" ? "opposing_search" : "setup",
            context: {},
            legalActions: legal,
            observed: obs,
          },
          createDecisionContext(`seed_${role}_${difficulty}_${personality}`, 0, 0, profile.budget),
        );

        assert.equal(legal.contains(res.action), true);
        assert.ok(res.workConsumed >= 1);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Strategic dual-side Province decisions (HQ belief, space, economy)
// ---------------------------------------------------------------------------

test("Hegemony hq.sweep prioritizes highest-posterior HQ environ; Insurgent relocates when revealed", async () => {
  const catalog = makeSyntheticProvinceCatalog(3, 2);
  const rules = makePublicRules(catalog);
  const expertProfile = resolveProvinceAiProfileConfig("expert", "hunter_killer");

  // Hegemony HQ sweep guided by ProvinceBeliefTracker posterior
  const heg = createProvinceAiAgent({
    role: "hegemony",
    difficulty: "expert",
    personality: "hunter_killer",
    agentSeed: "heg_hq_test",
  });
  const hegObs = makeObservedV2(catalog, "hegemony", {
    hq: {
      mode: "relocatable_extension",
      role: "hegemony",
      hqExists: true,
      destroyed: false,
      excludedPlanetIds: ["planet_0"],
      immutableFacts: [
        {
          id: "fact_1",
          kind: "hq_confirmed",
          turn: 1,
          playerTurnOrdinal: 1,
          planetId: "planet_2",
          environId: "env_2_1",
          text: "Confirmed at env_2_1",
        },
      ],
    },
  });
  heg.init(
    rules,
    {
      role: "hegemony",
      campaignId: catalog.manifest.id,
      scenarioId: catalog.scenarioId,
      initialObserved: hegObs,
    },
    expertProfile,
  );

  const sweepCandidates: ActionPayload[] = [
    { type: "hq.sweep", data: { pass: true } },
    { type: "hq.sweep", data: { environId: "env_1_0", mode: "character" } },
    { type: "hq.sweep", data: { environId: "env_2_1", mode: "character" } },
  ];
  const sweepRes = await heg.decide(
    {
      promptOrdinal: 1,
      kind: "hq.sweep",
      deadlinePhase: "opposing_search",
      context: {},
      legalActions: createCandidateLegalActionSpace(sweepCandidates),
      observed: hegObs,
    },
    createDecisionContext("heg_hq_test", 0, 1, expertProfile.budget),
  );
  assert.equal((sweepRes.action.data as Record<string, unknown>)["environId"], "env_2_1");

  // Space leader selection picks highest spaceLeadership
  const leaderCandidates: ActionPayload[] = [
    { type: "space.nameLeader", data: { leaderId: "chr_heg_captain" } },
    { type: "space.nameLeader", data: { leaderId: "chr_heg_admiral" } },
  ];
  const leaderRes = await heg.decide(
    {
      promptOrdinal: 2,
      kind: "space.nameLeader",
      deadlinePhase: "space_combat",
      context: {},
      legalActions: createCandidateLegalActionSpace(leaderCandidates),
      observed: hegObs,
    },
    createDecisionContext("heg_hq_test", 0, 2, expertProfile.budget),
  );
  assert.equal((leaderRes.action.data as Record<string, unknown>)["leaderId"], "chr_heg_admiral");

  // Insurgent relocates when HQ is revealed, passes when unrevealed and safe
  const ins = createProvinceAiAgent({
    role: "insurgent",
    difficulty: "expert",
    personality: "shadow_cell",
    agentSeed: "ins_hq_test",
  });
  const insProfile = resolveProvinceAiProfileConfig("expert", "shadow_cell");
  const safeObs = makeObservedV2(catalog, "insurgent", {
    hq: {
      mode: "relocatable_extension",
      role: "insurgent",
      locationEnvironId: "env_2_1",
      locationPlanetId: "planet_2",
      hqRevealed: false,
      destroyed: false,
      inTransitDestinationPlanetId: null,
      cooldownRemainingPlayerTurns: 0,
      privateBalance: 10,
      immutableFacts: [],
      excludedPlanetIds: [],
    },
  });
  ins.init(
    rules,
    {
      role: "insurgent",
      campaignId: catalog.manifest.id,
      scenarioId: catalog.scenarioId,
      initialObserved: safeObs,
    },
    insProfile,
  );
  const relocCandidates: ActionPayload[] = [
    { type: "hq.initiateRelocation", data: { pass: true } },
    { type: "hq.initiateRelocation", data: { destinationEnvironId: "env_1_1" } },
  ];
  const safeRes = await ins.decide(
    {
      promptOrdinal: 0,
      kind: "hq.initiateRelocation",
      deadlinePhase: "hq_transit_init",
      context: {},
      legalActions: createCandidateLegalActionSpace(relocCandidates),
      observed: safeObs,
    },
    createDecisionContext("ins_hq_test", 0, 0, insProfile.budget),
  );
  assert.equal((safeRes.action.data as Record<string, unknown>)["pass"], true);

  const revealedObs = makeObservedV2(catalog, "insurgent", {
    obsSeq: 2,
    hq: {
      mode: "relocatable_extension",
      role: "insurgent",
      locationEnvironId: "env_2_1",
      locationPlanetId: "planet_2",
      hqRevealed: true,
      destroyed: false,
      inTransitDestinationPlanetId: null,
      cooldownRemainingPlayerTurns: 0,
      privateBalance: 10,
      immutableFacts: [],
      excludedPlanetIds: [],
    },
  });
  const dangerRes = await ins.decide(
    {
      promptOrdinal: 1,
      kind: "hq.initiateRelocation",
      deadlinePhase: "hq_transit_init",
      context: {},
      legalActions: createCandidateLegalActionSpace(relocCandidates),
      observed: revealedObs,
    },
    createDecisionContext("ins_hq_test", 2, 1, insProfile.budget),
  );
  assert.equal(
    (dangerRes.action.data as Record<string, unknown>)["destinationEnvironId"],
    "env_1_1",
  );
});

// ---------------------------------------------------------------------------
// 3. Forward-model lookahead integration (determinize + step + buildLegalActionSpace)
// ---------------------------------------------------------------------------

test("ProvinceHeuristicAgentV2 runs bounded determinized lookahead when forward-model hooks are injected", async () => {
  const catalog = makeSyntheticProvinceCatalog(2, 2);
  const rules = makePublicRules(catalog);
  let determinizeCalls = 0;
  let stepCalls = 0;

  const agent = new ProvinceHeuristicAgentV2({
    role: "hegemony",
    difficulty: "standard",
    personality: "balanced",
    agentSeed: "fm_lookahead_seed",
    forwardModel: {
      determinize: (obs, r, particle, rng) => {
        determinizeCalls += 1;
        return determinize(obs, r, particle, rng);
      },
      step: (s, a, c) => {
        stepCalls += 1;
        return step(s, a, c);
      },
      buildLegalActionSpace: (obs, r) => buildLegalActionSpace(obs, r),
    },
  });

  const obs = makeObservedV2(catalog, "hegemony");
  const profile = resolveProvinceAiProfileConfig("standard", "balanced");
  agent.init(
    rules,
    {
      role: "hegemony",
      campaignId: catalog.manifest.id,
      scenarioId: catalog.scenarioId,
      initialObserved: obs,
    },
    profile,
  );

  const legal = createCandidateLegalActionSpace([
    { type: "hq.sweep", data: { pass: true } },
    { type: "hq.sweep", data: { environId: "env_0_0", mode: "character" } },
    { type: "hq.sweep", data: { environId: "env_1_1", mode: "character" } },
  ]);

  const res = await agent.decide(
    {
      promptOrdinal: 0,
      kind: "hq.sweep",
      deadlinePhase: "opposing_search",
      context: {},
      legalActions: legal,
      observed: obs,
    },
    createDecisionContext("fm_lookahead_seed", 0, 0, {
      ...DEFAULT_WORK_BUDGETS.standard,
      maxSearchWorlds: 3,
      maxSimSteps: 12,
      beamWidth: 3,
    }),
  );

  assert.equal(legal.contains(res.action), true);
  assert.ok(determinizeCalls >= 1, `expected determinize calls >= 1, got ${determinizeCalls}`);
  assert.ok(stepCalls >= 1, `expected step calls >= 1, got ${stepCalls}`);
  assert.ok(stepCalls <= 12, `expected step calls <= maxSimSteps (12), got ${stepCalls}`);
});

// ---------------------------------------------------------------------------
// 4. Twin-world invariance (Hidden-HQ for Hegemony & Hidden-Strength for Insurgent)
// ---------------------------------------------------------------------------

test("Twin-world invariance: Hegemony chooses bit-identically across hidden-HQ twin worlds", async () => {
  const catalog = makeSyntheticProvinceCatalog(3, 3);
  const rules = makePublicRules(catalog);
  const profile = resolveProvinceAiProfileConfig("veteran", "hunter_killer");

  // World A has hidden HQ at env_0_1; World B has hidden HQ at env_2_2.
  // Both worlds produce identical Hegemony ObservedStateV2 & ObservationEvents.
  const obsWorldA = makeObservedV2(catalog, "hegemony", { obsSeq: 3, turn: 2 });
  const obsWorldB = makeObservedV2(catalog, "hegemony", { obsSeq: 3, turn: 2 });

  const events: ObservationEvent[] = [
    { seq: 1, turn: 1, phase: "interplanetary_movement", kind: "unit.moved", body: { planetId: "planet_0" } },
    { seq: 2, turn: 1, phase: "opposing_search", kind: "search.missed", body: { environId: "env_0_0" } },
    { seq: 3, turn: 2, phase: "opposing_search", kind: "phase.entered", body: { phase: "opposing_search" } },
  ];

  const agentA = createProvinceAiAgent({
    id: "heg_twin",
    role: "hegemony",
    difficulty: "veteran",
    personality: "hunter_killer",
    agentSeed: "twin_hq_seed",
  });
  const agentB = createProvinceAiAgent({
    id: "heg_twin",
    role: "hegemony",
    difficulty: "veteran",
    personality: "hunter_killer",
    agentSeed: "twin_hq_seed",
  });

  const setupA = {
    role: "hegemony" as const,
    campaignId: catalog.manifest.id,
    scenarioId: catalog.scenarioId,
    initialObserved: makeObservedV2(catalog, "hegemony", { obsSeq: 0, turn: 1 }),
  };
  const setupB = {
    role: "hegemony" as const,
    campaignId: catalog.manifest.id,
    scenarioId: catalog.scenarioId,
    initialObserved: makeObservedV2(catalog, "hegemony", { obsSeq: 0, turn: 1 }),
  };

  agentA.init(rules, setupA, profile);
  agentB.init(rules, setupB, profile);

  agentA.observe(
    { role: "hegemony", fromSeq: 1, toSeq: 3, events, snapshot: obsWorldA },
    createObserveContext("twin_hq_seed", profile.budget.maxBeliefParticles),
  );
  agentB.observe(
    { role: "hegemony", fromSeq: 1, toSeq: 3, events, snapshot: obsWorldB },
    createObserveContext("twin_hq_seed", profile.budget.maxBeliefParticles),
  );

  const legal = createCandidateLegalActionSpace([
    { type: "hq.sweep", data: { pass: true } },
    { type: "hq.sweep", data: { environId: "env_0_1", mode: "character" } },
    { type: "hq.sweep", data: { environId: "env_1_2", mode: "character" } },
    { type: "hq.sweep", data: { environId: "env_2_2", mode: "character" } },
  ]);

  const resA = await agentA.decide(
    {
      promptOrdinal: 0,
      kind: "hq.sweep",
      deadlinePhase: "opposing_search",
      context: {},
      legalActions: legal,
      observed: obsWorldA,
    },
    createDecisionContext("twin_hq_seed", 3, 0, profile.budget),
  );
  const resB = await agentB.decide(
    {
      promptOrdinal: 0,
      kind: "hq.sweep",
      deadlinePhase: "opposing_search",
      context: {},
      legalActions: legal,
      observed: obsWorldB,
    },
    createDecisionContext("twin_hq_seed", 3, 0, profile.budget),
  );

  assert.equal(canonicalStringify(resA), canonicalStringify(resB));
  assert.equal(agentA.snapshot().stateHash, agentB.snapshot().stateHash);
  assert.deepEqual(agentA.serializeContinuation(), agentB.serializeContinuation());
});

test("Twin-world invariance: Insurgent chooses bit-identically across hidden-strength twin worlds", async () => {
  const catalog = makeSyntheticProvinceCatalog(2, 2);
  const rules = makePublicRules(catalog);
  const profile = resolveProvinceAiProfileConfig("standard", "strike_vanguard");

  // World A has hidden 2x u_heg_militia (str 2); World B has hidden 2x u_heg_line (str 8).
  // Both project an identical concealed stack (count: 2) to the Insurgent viewer.
  const makeTwinInsurgentObs = (): ObservedStateV2 => {
    const base = makeObservedV2(catalog, "insurgent", { obsSeq: 2, turn: 1, phase: "environ_military_combat" });
    return {
      ...base,
      planets: base.planets.map((p, pIdx) =>
        pIdx === 0
          ? {
              ...p,
              environs: p.environs.map((e, eIdx) =>
                eIdx === 0
                  ? {
                      ...e,
                      military: [
                        {
                          kind: "revealed_unit" as const,
                          unitId: "vh_u_1",
                          templateId: "u_ins_corvette",
                          role: "insurgent" as const,
                          environCombat: 2,
                          spaceCombat: 4,
                          mobile: true,
                        },
                        {
                          kind: "concealed_stack" as const,
                          handle: "vh_s_1",
                          firstObservedSeq: 1,
                          environId: e.id,
                          role: "hegemony" as const,
                          count: 2,
                        },
                      ],
                    }
                  : e,
              ),
            }
          : p,
      ),
    };
  };

  const obsA = makeTwinInsurgentObs();
  const obsB = makeTwinInsurgentObs();

  const insA = createProvinceAiAgent({
    id: "ins_twin",
    role: "insurgent",
    difficulty: "standard",
    personality: "strike_vanguard",
    agentSeed: "twin_str_seed",
  });
  const insB = createProvinceAiAgent({
    id: "ins_twin",
    role: "insurgent",
    difficulty: "standard",
    personality: "strike_vanguard",
    agentSeed: "twin_str_seed",
  });

  insA.init(
    rules,
    { role: "insurgent", campaignId: catalog.manifest.id, scenarioId: catalog.scenarioId, initialObserved: obsA },
    profile,
  );
  insB.init(
    rules,
    { role: "insurgent", campaignId: catalog.manifest.id, scenarioId: catalog.scenarioId, initialObserved: obsB },
    profile,
  );

  const legal = createCandidateLegalActionSpace([
    { type: "combat.declare", data: { environId: "env_0_0", declare: false } },
    { type: "combat.declare", data: { environId: "env_0_0", declare: true } },
  ]);

  const resA = await insA.decide(
    {
      promptOrdinal: 0,
      kind: "combat.declare",
      deadlinePhase: "environ_military_combat",
      context: { environId: "env_0_0" },
      legalActions: legal,
      observed: obsA,
    },
    createDecisionContext("twin_str_seed", 2, 0, profile.budget),
  );
  const resB = await insB.decide(
    {
      promptOrdinal: 0,
      kind: "combat.declare",
      deadlinePhase: "environ_military_combat",
      context: { environId: "env_0_0" },
      legalActions: legal,
      observed: obsB,
    },
    createDecisionContext("twin_str_seed", 2, 0, profile.budget),
  );

  assert.equal(canonicalStringify(resA), canonicalStringify(resB));
  assert.equal(insA.snapshot().stateHash, insB.snapshot().stateHash);
  assert.deepEqual(insA.serializeContinuation(), insB.serializeContinuation());
});

// ---------------------------------------------------------------------------
// 5. Snapshot <= 4,096 B continuation budget & binary round-trip
// ---------------------------------------------------------------------------

test("ProvinceHeuristicAgentV2 continuation stays strictly <= 4,096 B even with saturated 256-entry posterior", () => {
  const catalog = makeSyntheticProvinceCatalog(4, 3);
  const rules = makePublicRules(catalog);
  const profile = resolveProvinceAiProfileConfig("expert", "balanced");
  const agent = createProvinceAiAgent({
    id: "budget_heg",
    role: "hegemony",
    difficulty: "expert",
    personality: "balanced",
    agentSeed: "budget_seed_0123456789abcdef",
  });
  const obs = makeObservedV2(catalog, "hegemony");
  agent.init(
    rules,
    { role: "hegemony", campaignId: catalog.manifest.id, scenarioId: catalog.scenarioId, initialObserved: obs },
    profile,
  );

  // Saturate posterior to max 256 entries + 4 treasury buckets
  const rawEntries: ProvinceHqPosteriorEntry[] = [];
  for (let i = 0; i < PROVINCE_HQ_BELIEF_MAX_ENTRIES + 40; i += 1) {
    rawEntries.push({
      environOrdinal: i % 12,
      revealed: i % 5 === 0,
      cooldownHorizonBucket: i % 16,
      inTransitDestOrdinalOrNull: i % 3 === 0 ? (i + 1) % 12 : PROVINCE_HQ_NULL_ORDINAL,
      currentTurnRelocationCount: i % 4,
      courierTransportOrdinalOrNull: i % 3 === 0 ? i % 2 : PROVINCE_HQ_NULL_ORDINAL,
      departureProfileKey: i % 3 === 0 ? (i % 64) : 0,
      courierDepartureDetected: i % 7 === 0,
      courierAlreadyDetected: i % 11 === 0,
      courierAttemptBreakOffOnArrival: i % 2 === 0,
      courierInterruptedPendingCheckpoint: i % 13 === 0,
      weight: 100 + i,
    });
  }
  const tracker = agent.getProvinceBeliefTracker();
  tracker.setRawPosterior(rawEntries);
  for (let rc = 0; rc < 4; rc += 1) {
    tracker.setTreasuryForRelocationCount(rc, 20 - rc * 4, rc * 4);
  }

  const bytes = agent.serializeContinuation();
  assert.ok(
    bytes.byteLength <= PROVINCE_AGENT_CONTINUATION_BUDGET_BYTES,
    `Expected continuation <= ${PROVINCE_AGENT_CONTINUATION_BUDGET_BYTES} B, got ${bytes.byteLength} B`,
  );
  assert.equal(agent.getContinuationByteLength(), bytes.byteLength);

  // Binary round-trip preserves exact stateHash
  const snapBefore = agent.snapshot();
  const clone = createProvinceAiAgent({
    id: "budget_heg",
    role: "hegemony",
    difficulty: "expert",
    personality: "balanced",
    agentSeed: "budget_seed_0123456789abcdef",
  });
  clone.init(
    rules,
    { role: "hegemony", campaignId: catalog.manifest.id, scenarioId: catalog.scenarioId, initialObserved: obs },
    profile,
  );
  clone.deserializeContinuation(bytes);
  assert.equal(clone.snapshot().stateHash, snapBefore.stateHash);
  assert.deepEqual(clone.serializeContinuation(), bytes);
});

// ---------------------------------------------------------------------------
// 6. foldAgentHistory parity: continuousPlay === snapshotPlusTail === fullRebuild
// ---------------------------------------------------------------------------

test("foldAgentHistory parity: continuousPlay === snapshotPlusTail === fullRebuild for both roles", async () => {
  const catalog = makeSyntheticProvinceCatalog(3, 2);
  const rules = makePublicRules(catalog);

  for (const role of ["hegemony", "insurgent"] as const) {
    const seed = `fold_parity_${role}`;
    const profile = resolveProvinceAiProfileConfig("standard", "balanced");
    const initObs = makeObservedV2(catalog, role, { obsSeq: 0, turn: 1 });
    const midObs = makeObservedV2(catalog, role, {
      obsSeq: 2,
      turn: 1,
      ...(role === "hegemony"
        ? {
            hq: {
              mode: "relocatable_extension" as const,
              role: "hegemony" as const,
              hqExists: true,
              destroyed: false,
              excludedPlanetIds: ["planet_0"],
              immutableFacts: [
                {
                  id: "f1",
                  kind: "hq_confirmed",
                  turn: 1,
                  playerTurnOrdinal: 1,
                  planetId: "planet_1",
                  environId: "env_1_0",
                  text: "Confirmed",
                },
              ],
            },
          }
        : {}),
    });
    const finalObs = makeObservedV2(catalog, role, {
      obsSeq: 4,
      turn: 2,
      ...(role === "hegemony"
        ? {
            hq: {
              mode: "relocatable_extension" as const,
              role: "hegemony" as const,
              hqExists: true,
              destroyed: false,
              excludedPlanetIds: ["planet_0"],
              immutableFacts: [
                {
                  id: "f1",
                  kind: "hq_confirmed",
                  turn: 1,
                  playerTurnOrdinal: 1,
                  planetId: "planet_1",
                  environId: "env_1_0",
                  text: "Confirmed",
                },
              ],
            },
          }
        : {}),
    });

    const eventsBatch1: ObservationEvent[] = [
      { seq: 1, turn: 1, phase: "interplanetary_movement", kind: "unit.moved", body: { planetId: "planet_1" } },
      { seq: 2, turn: 1, phase: "opposing_search", kind: "search.resolved", body: { environId: "env_1_0" } },
    ];
    const eventsBatch2: ObservationEvent[] = [
      { seq: 3, turn: 2, phase: "resource_administration", kind: "turn.started", body: { turn: 2 } },
      { seq: 4, turn: 2, phase: "opposing_search", kind: "phase.entered", body: { phase: "opposing_search" } },
    ];
    const allEvents = [...eventsBatch1, ...eventsBatch2];

    const roleSetup = {
      role,
      campaignId: catalog.manifest.id,
      scenarioId: catalog.scenarioId,
      initialObserved: initObs,
    };

    const obsCtx = createObserveContext(seed, profile.budget.maxBeliefParticles);
    const legal1 = createCandidateLegalActionSpace([
      { type: "province.upgradePdb", data: { pass: true } },
      { type: "province.upgradePdb", data: { planetId: "planet_1" } },
    ]);
    const legal2 = createCandidateLegalActionSpace([
      { type: "space.move", data: { pass: true } },
      { type: "space.move", data: { destinationPlanetId: "planet_2" } },
    ]);

    // Path A: Continuous Play
    const contAgent = createProvinceAiAgent({ id: `parity_${role}`, role, agentSeed: seed });
    contAgent.init(rules, roleSetup, profile);
    contAgent.observe({ role, fromSeq: 1, toSeq: 2, events: eventsBatch1, snapshot: midObs }, obsCtx);
    const d1 = await contAgent.decide(
      {
        promptOrdinal: 0,
        kind: "province.upgradePdb",
        deadlinePhase: "resource_administration",
        context: {},
        legalActions: legal1,
        observed: midObs,
      },
      createDecisionContext(seed, 2, 0, profile.budget),
    );
    const rec1: DecisionRecord = {
      obsSeq: 2,
      promptOrdinal: 0,
      action: d1.action,
      workConsumed: d1.workConsumed,
      aborted: false,
      planAfter: d1.planAfter,
    };

    const midSnap = contAgent.snapshot();

    contAgent.observe({ role, fromSeq: 3, toSeq: 4, events: eventsBatch2, snapshot: finalObs }, obsCtx);
    const d2 = await contAgent.decide(
      {
        promptOrdinal: 1,
        kind: "space.move",
        deadlinePhase: "interplanetary_movement",
        context: {},
        legalActions: legal2,
        observed: finalObs,
      },
      createDecisionContext(seed, 4, 1, profile.budget),
    );
    const rec2: DecisionRecord = {
      obsSeq: 4,
      promptOrdinal: 1,
      action: d2.action,
      workConsumed: d2.workConsumed,
      aborted: false,
      planAfter: d2.planAfter,
    };
    const contSnap = contAgent.snapshot();

    // Path B: Snapshot + Tail
    const tailAgent = createProvinceAiAgent({ id: `parity_${role}`, role, agentSeed: seed });
    tailAgent.init(rules, roleSetup, profile);
    tailAgent.restore(
      midSnap,
      { role, fromSeq: 3, toSeq: 4, events: eventsBatch2, snapshot: finalObs },
      [rec2],
      obsCtx,
    );
    const tailSnap = tailAgent.snapshot();

    // Path C: Full Rebuild via foldAgentHistory
    const rebuildAgent = createProvinceAiAgent({ id: `parity_${role}`, role, agentSeed: seed });
    const rebuildSnap = foldAgentHistory(
      rebuildAgent,
      rules,
      roleSetup,
      profile,
      allEvents,
      finalObs,
      [rec1, rec2],
      obsCtx,
    );

    assert.equal(contSnap.stateHash, tailSnap.stateHash, `continuous vs snapshotPlusTail mismatch for ${role}`);
    assert.equal(contSnap.stateHash, rebuildSnap.stateHash, `continuous vs fullRebuild mismatch for ${role}`);
    assert.equal(canonicalStringify(contSnap), canonicalStringify(tailSnap));
    assert.equal(canonicalStringify(contSnap), canonicalStringify(rebuildSnap));
  }
});

// ---------------------------------------------------------------------------
// 7. AbortSignalLike preemption (pre-aborted and mid-search abort)
// ---------------------------------------------------------------------------

test("ProvinceHeuristicAgentV2 respects AbortSignalLike preemption cleanly", async () => {
  const catalog = makeSyntheticProvinceCatalog(2, 2);
  const rules = makePublicRules(catalog);
  const profile = resolveProvinceAiProfileConfig("expert", "balanced");
  const obs = makeObservedV2(catalog, "hegemony");

  const legal = createCandidateLegalActionSpace([
    { type: "hq.sweep", data: { pass: true } },
    { type: "hq.sweep", data: { environId: "env_0_0", mode: "character" } },
    { type: "hq.sweep", data: { environId: "env_1_1", mode: "character" } },
  ]);

  // Case 1: Pre-aborted signal returns immediately with safe legal fallback
  const preAgent = createProvinceAiAgent({ role: "hegemony", difficulty: "expert", agentSeed: "abort_pre" });
  preAgent.init(
    rules,
    { role: "hegemony", campaignId: catalog.manifest.id, scenarioId: catalog.scenarioId, initialObserved: obs },
    profile,
  );
  const bestReported: ActionPayload[] = [];
  const preRes = await preAgent.decide(
    {
      promptOrdinal: 0,
      kind: "hq.sweep",
      deadlinePhase: "opposing_search",
      context: {},
      legalActions: legal,
      observed: obs,
    },
    createDecisionContext("abort_pre", 0, 0, profile.budget, {
      signal: { aborted: true, reason: "timeout" },
      onBestAction: (a) => bestReported.push(a),
    }),
  );
  assert.equal(legal.contains(preRes.action), true);
  assert.equal(preRes.workConsumed, 1);
  assert.ok(bestReported.length >= 1);

  // Case 2: Mid-search abort stops forward-model lookahead early
  let checks = 0;
  let stepInvocations = 0;
  const dynamicSignal: AbortSignalLike = {
    get aborted() {
      checks += 1;
      return checks > 6;
    },
  };
  const midAgent = new ProvinceHeuristicAgentV2({
    role: "hegemony",
    difficulty: "expert",
    agentSeed: "abort_mid",
    forwardModel: {
      determinize,
      step: (s, a, c) => {
        stepInvocations += 1;
        return step(s, a, c);
      },
    },
  });
  midAgent.init(
    rules,
    { role: "hegemony", campaignId: catalog.manifest.id, scenarioId: catalog.scenarioId, initialObserved: obs },
    profile,
  );
  const midRes = await midAgent.decide(
    {
      promptOrdinal: 0,
      kind: "hq.sweep",
      deadlinePhase: "opposing_search",
      context: {},
      legalActions: legal,
      observed: obs,
    },
    createDecisionContext("abort_mid", 0, 0, {
      ...DEFAULT_WORK_BUDGETS.expert,
      maxSearchWorlds: 12,
      maxSimSteps: 200,
      beamWidth: 3,
    }, { signal: dynamicSignal }),
  );
  assert.equal(legal.contains(midRes.action), true);
  assert.ok(stepInvocations < 36, `Expected mid-search abort to stop early, got ${stepInvocations} steps`);
});

// ---------------------------------------------------------------------------
// 8. worker-entry.ts runtime & boundary check
// ---------------------------------------------------------------------------

test("worker-entry.ts supports province_heuristic_v2 lifecycle & maintains 0 forbidden transitive edges", async () => {
  const catalog = makeSyntheticProvinceCatalog(3, 2);
  const rules = makePublicRules(catalog);

  for (const role of ["hegemony", "insurgent"] as const) {
    const runtime = createWorkerAiRuntime();
    const obs = makeObservedV2(catalog, role, { obsSeq: 0, turn: 1 });
    const profile = resolveProvinceAiProfileConfig("standard", "balanced");

    const initResp = await handleAiWorkerMessage(runtime, {
      type: "init",
      requestId: `init_${role}`,
      agentKind: "province_heuristic_v2",
      agentSeed: `worker_seed_${role}`,
      publicRules: rules,
      roleSetup: {
        role,
        campaignId: catalog.manifest.id,
        scenarioId: catalog.scenarioId,
        initialObserved: obs,
      },
      profile,
      personality: "balanced",
    });
    assert.equal(initResp.type, "ok");
    assert.ok(runtime.getAgent() instanceof ProvinceHeuristicAgentV2);
    assert.ok(runtime.getProvinceBeliefTracker() !== null);

    const obs2 = makeObservedV2(catalog, role, { obsSeq: 1, turn: 1 });
    const obsResp = await handleAiWorkerMessage(runtime, {
      type: "observe",
      requestId: `obs_${role}`,
      batch: {
        role,
        fromSeq: 1,
        toSeq: 1,
        events: [{ seq: 1, turn: 1, phase: "opposing_search", kind: "phase.entered", body: {} }],
        snapshot: obs2,
      },
    });
    assert.equal(obsResp.type, "ok");

    const decResp = await handleAiWorkerMessage(runtime, {
      type: "decide",
      requestId: `dec_${role}`,
      promptOrdinal: 0,
      kind: "province.upgradePdb",
      deadlinePhase: "resource_administration",
      context: {},
      observed: obs2,
      candidateActions: [
        { type: "province.upgradePdb", data: { pass: true } },
        { type: "province.upgradePdb", data: { planetId: "planet_0" } },
      ],
    });
    assert.equal(decResp.type, "decision");

    const snapResp = await handleAiWorkerMessage(runtime, {
      type: "snapshot",
      requestId: `snap_${role}`,
    });
    assert.equal(snapResp.type, "snapshot");
    assert.ok(snapResp.provinceBeliefContinuation !== null);
    assert.ok(snapResp.provinceBeliefContinuation.byteLength <= PROVINCE_AGENT_CONTINUATION_BUDGET_BYTES);

    const restoreResp = await handleAiWorkerMessage(runtime, {
      type: "restore",
      requestId: `rest_${role}`,
      snapshot: snapResp.snapshot,
      tail: { role, fromSeq: 2, toSeq: 2, events: [], snapshot: obs2 },
      tailDecisions: [],
      provinceBeliefContinuation: snapResp.provinceBeliefContinuation,
    });
    assert.equal(restoreResp.type, "ok");

    const disposeResp = await handleAiWorkerMessage(runtime, {
      type: "dispose",
      requestId: `disp_${role}`,
    });
    assert.equal(disposeResp.type, "ok");
    assert.equal(runtime.isInitialized(), false);
  }

  // Verify worker-entry.ts and province-agent.ts have zero boundary violations
  assert.equal(isWorkerRoot("engine/ai/worker-entry.ts"), true);
  const violations = checkBoundaries(process.cwd());
  const aiViolations = violations.filter(
    (v) => v.file === "engine/ai/worker-entry.ts" || v.file === "engine/ai/province-agent.ts",
  );
  assert.deepEqual(aiViolations, []);
});

// ---------------------------------------------------------------------------
// 9. StarSystemHeuristicAgent V1 bridge safe Province fallback
// ---------------------------------------------------------------------------

test("StarSystemHeuristicAgent provides safe Province fallback scoring for V1 bridge callers", () => {
  const catalog = makeSyntheticProvinceCatalog(2, 2);
  const v1 = createStarSystemAiAgent({
    role: "hegemony",
    seed: "v1_bridge_province",
    difficulty: "expert",
    personality: "balanced",
  });
  const obs: ObservedState = {
    viewerRole: "hegemony",
    campaignId: catalog.manifest.id,
    scenarioId: catalog.scenarioId,
    revision: 1,
    viewRevision: 1,
    turn: 1,
    phase: "opposing_search",
    pendingDecisions: [],
    knownSecretBaseLocationId: null,
    secretBaseRevealed: false,
    actionCount: 1,
    turnContext: {
      turn: 1,
      turnLimit: 12,
      activeTurnRole: "hegemony",
      phase: "opposing_search",
      intelObjective: { insurgent: false, hegemony: false },
    },
    planets: catalog.systems[0]!.planets.map((p) => ({
      id: p.id,
      controlState: "hegemony_controlled" as const,
      actualController: "hegemony" as const,
      loyalty: 0 as const,
      coupMarker: false,
      pdbLevel: 0 as const,
      pdbStatus: "down" as const,
      popularSurgeEnvironId: null,
      environs: p.environs.map((e) => ({
        id: e.id,
        planetId: p.id,
        military: [],
        operatives: [],
        missionGroups: [],
        hasInsurgentCamp: false,
        reactionStatus: "not_eligible" as const,
      })),
    })),
  };

  const chosen = v1.selectDecision({
    observed: obs,
    prompt: {
      promptId: "p_1",
      role: "hegemony",
      kind: "hq.sweep",
      context: {},
    },
    legal: {
      mode: "enumerated",
      actions: [
        { kind: "hq.sweep", payload: { pass: true } },
        { kind: "hq.sweep", payload: { environId: "env_0_0", mode: "character" } },
      ],
    },
    catalog,
  });
  assert.equal(chosen.kind, "hq.sweep");
  assert.equal(chosen.payload["environId"], "env_0_0");
});
