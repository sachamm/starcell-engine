import assert from "node:assert/strict";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { deriveDecisionRng } from "../../engine/ai/v2/rng.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG, type HqMode, type RulesTier } from "../../engine/core/config.js";
import type { ObservedStateV2 } from "../../engine/core/observation.js";
import type { GameState } from "../../engine/core/state.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { createStarSystemSession } from "../../engine/rules/star-system.js";
import { evaluateTurnLimitVictory } from "../../engine/rules/victory.js";
import { compileRuleset } from "../../engine/rules/compile.js";
import { createIntentKernel } from "../../engine/rules/legal/index.js";
import {
  buildLegalActionSpace,
  determinize,
  EnumeratingChanceSource,
  makeBernoulliNode,
  makeDieRollNode,
  projectSimStateForSide,
  RngChanceSource,
  step,
  wrapLegacyLegalActionSet,
  type BeliefParticle,
  type PublicRules,
  type SimState,
} from "../../engine/rules/forward-model/index.js";

function makeRules(tier: RulesTier, hqMode: HqMode): PublicRules {
  return {
    rulesHash: `rules_${tier}_${hqMode}`,
    ruleset: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
      tier,
      hqMode,
    },
    catalog: {
      manifest: {} as never,
      scenarioId: `scen_${tier}`,
      scenarioName: `Scenario ${tier}`,
      turnLimit: tier === "galactic" ? 20 : 6,
      ruleset: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier, hqMode },
      systems: [],
      speciesProfiles: [],
      creatures: [],
      factions: [],
      characters: [],
      units: [
        {
          id: "tpl_ins_militia",
          name: "Militia",
          role: "insurgent",
          spaceCombat: 0,
          environCombat: 2,
          mobile: true,
          hiddenStrength: true,
        },
        {
          id: "tpl_ins_commando",
          name: "Commando",
          role: "insurgent",
          spaceCombat: 0,
          environCombat: 4,
          mobile: true,
          hiddenStrength: true,
        },
        {
          id: "tpl_heg_garrison",
          name: "Garrison",
          role: "hegemony",
          spaceCombat: 0,
          environCombat: 3,
          mobile: false,
          hiddenStrength: true,
        },
      ] as never,
      missions: [],
      possessions: [],
      transports: [],
      victorySchedule: {} as never,
    },
  };
}

function makeObservedFixture(
  tier: RulesTier,
  hqMode: HqMode,
  viewerRole: "insurgent" | "hegemony",
  planetCount = 3,
): ObservedStateV2 {
  const planets = [];
  for (let p = 1; p <= planetCount; p += 1) {
    planets.push({
      id: `planet_${p}`,
      controlState: "hegemony_control",
      actualController: "hegemony",
      loyalty: 1,
      coupMarker: false,
      pdbLevel: 1,
      pdbStatus: "up",
      popularSurgeEnvironId: null,
      environs: [
        {
          id: `env_${p}_a`,
          planetId: `planet_${p}`,
          military: [
            {
              kind: "revealed_unit" as const,
              unitId: `u_${viewerRole}_${p}`,
              templateId: viewerRole === "insurgent" ? "tpl_ins_militia" : "tpl_heg_garrison",
              role: viewerRole,
              environCombat: 3,
              mobile: true,
            },
            {
              kind: "concealed_stack" as const,
              handle: `h_${p}_1`,
              firstObservedSeq: p,
              environId: `env_${p}_a`,
              role: viewerRole === "insurgent" ? ("hegemony" as const) : ("insurgent" as const),
              count: 2,
            },
          ],
          operatives: [],
          missionGroups: [],
          hasInsurgentCamp: false,
          reactionStatus: "available" as const,
        },
        {
          id: `env_${p}_b`,
          planetId: `planet_${p}`,
          military: [],
          operatives: [],
          missionGroups: [],
          hasInsurgentCamp: false,
          reactionStatus: "not_eligible" as const,
        },
      ],
    });
  }

  let hq: ObservedStateV2["hq"];
  if (hqMode === "disabled") {
    hq = { mode: "disabled" };
  } else if (viewerRole === "insurgent") {
    hq = {
      mode: hqMode,
      role: "insurgent",
      locationEnvironId: "env_1_b",
      locationPlanetId: "planet_1",
      hqRevealed: false,
      destroyed: false,
      inTransitDestinationPlanetId: null,
      cooldownRemainingPlayerTurns: 0,
      privateBalance: tier === "galactic" ? 10 : 4,
    };
  } else if (hqMode === "fixed_baseline") {
    hq = {
      mode: "fixed_baseline",
      role: "hegemony",
      hqExists: true,
      destroyed: false,
      disclosedLocationEnvironId: null,
      excludedPlanetIds: ["planet_1"],
    };
  } else {
    hq = {
      mode: "relocatable_extension",
      role: "hegemony",
      hqExists: true,
      destroyed: false,
      excludedPlanetIds: ["planet_1"],
      immutableFacts: [
        {
          id: "fact_1",
          kind: "planet_excluded",
          turn: 1,
          playerTurnOrdinal: 2,
          planetId: "planet_1",
          text: "Excluded as of T1",
        },
      ],
    };
  }

  return {
    viewerRole,
    campaignId: "camp_fm",
    scenarioId: `scen_${tier}`,
    tier,
    obsSeq: 5,
    turn: 2,
    phase: "movement",
    activeTurnRole: viewerRole,
    turnLimit: tier === "galactic" ? 20 : 6,
    intelObjective: { insurgent: false, hegemony: false },
    planets,
    deckSummary: {
      drawPileCount: 14,
      discardPileCount: 3,
      resolvingCount: 0,
      reservedBonusCount: 0,
    },
    waitingOn: [],
    hasActiveDecision: true,
    hq,
    terminalOutcome: null,
  };
}

describe("Phase 3.0 Decoupled Generic Forward Model (SimState, ChanceSource, determinize, LegalActionSpace)", () => {
  it("structurally prevents assigning authoritative GameState to branded SimState", () => {
    const acceptSimState = (s: SimState): string => s.campaignId;
    const rawAuthoritative = {} as GameState;
    // @ts-expect-error Authoritative GameState MUST NOT be assignable to branded SimState
    const _typeCheckGuard = () => acceptSimState(rawAuthoritative);
    assert.equal(typeof _typeCheckGuard, "function");
  });

  it("satisfies Projection Consistency Property across T1, T2, T3 and all hqModes including unobservedRelocationDebits", () => {
    const cases: readonly {
      readonly tier: RulesTier;
      readonly hqMode: HqMode;
      readonly viewerRole: "insurgent" | "hegemony";
      readonly particle: BeliefParticle;
    }[] = [
      {
        tier: "star_system",
        hqMode: "disabled",
        viewerRole: "insurgent",
        particle: {},
      },
      {
        tier: "star_system",
        hqMode: "disabled",
        viewerRole: "hegemony",
        particle: { concealedUnits: { "env_1_a::insurgent": ["tpl_ins_militia", "tpl_ins_commando"] } },
      },
      {
        tier: "province",
        hqMode: "relocatable_extension",
        viewerRole: "hegemony",
        particle: {
          hqLocationEnvironId: "env_2_b",
          hqLocationPlanetId: "planet_2",
          hqRevealed: true, // hidden from Hegemony under relocatable_extension!
          unobservedRelocationDebits: 4,
        },
      },
      {
        tier: "province",
        hqMode: "relocatable_extension",
        viewerRole: "insurgent",
        particle: { unobservedRelocationDebits: 2 },
      },
      {
        tier: "galactic",
        hqMode: "fixed_baseline",
        viewerRole: "hegemony",
        particle: {
          hqLocationEnvironId: "env_3_b",
          hqLocationPlanetId: "planet_3",
          strategicAssignmentQueue: ["assign_1", "assign_2"],
        },
      },
      {
        tier: "galactic",
        hqMode: "relocatable_extension",
        viewerRole: "hegemony",
        particle: {
          hqLocationEnvironId: "env_3_a",
          hqLocationPlanetId: "planet_3",
          hqRevealed: false,
          unobservedRelocationDebits: 8,
        },
      },
    ];

    for (const c of cases) {
      const rules = makeRules(c.tier, c.hqMode);
      const obs = makeObservedFixture(c.tier, c.hqMode, c.viewerRole);
      const rng = deriveDecisionRng("det-prop-seed", obs.obsSeq, 1);
      const sim: SimState = determinize(obs, rules, c.particle, rng);

      // Verify unobservedRelocationDebits applied internally without leaking into projection
      if (c.particle.unobservedRelocationDebits !== undefined) {
        assert.equal(sim.hq.unobservedRelocationDebits, c.particle.unobservedRelocationDebits);
      }

      const reprojected = projectSimStateForSide(sim, c.viewerRole, rules);
      assert.deepEqual(
        reprojected,
        obs,
        `Projection Consistency failed for tier=${c.tier}, hqMode=${c.hqMode}, role=${c.viewerRole}`,
      );
    }
  });

  it("preserves SimState branding across multi-step rollouts and supports EnumeratingChanceSource exact probabilities", () => {
    const rules = makeRules("province", "relocatable_extension");
    const obs = makeObservedFixture("province", "relocatable_extension", "hegemony");
    const rng = deriveDecisionRng("rollout-seed", 5, 1);
    let sim: SimState = determinize(obs, rules, { hqLocationEnvironId: "env_2_a" }, rng);
    const chance = new RngChanceSource(rng.fork("sim"));

    // Multi-step rollout preserves SimState brand
    const r1 = step(sim, { type: "ops.move", data: { unitId: "u_hegemony_1", toEnvironId: "env_1_b" } }, chance);
    sim = r1.state;
    const r2 = step(sim, { type: "combat.declare", data: { environId: "env_2_a" } }, chance);
    sim = r2.state;
    assert.equal(sim.units["u_hegemony_1"]!.environId, "env_1_b");
    assert.equal(r2.events[0]!.kind, "combat.resolved");

    // EnumeratingChanceSource exact finite enumeration (2 independent chance nodes: 6 * 2 = 12 branches)
    const enumerator = new EnumeratingChanceSource();
    const branches = enumerator.enumerateBranches((ch) => {
      const die = ch.resolve(makeDieRollNode("d6", 6));
      const coin = ch.resolve(makeBernoulliNode("det", 0.25));
      return { die, coin };
    });
    assert.equal(branches.length, 12);
    const totalProb = branches.reduce((acc, b) => acc + b.probability, 0);
    assert.ok(Math.abs(totalProb - 1) < 1e-12, `Probabilities must sum to 1 (got ${totalProb})`);
  });

  it("reconstructs LegalActionSpace strictly from (ObservedStateV2, PublicRules) with public-only HQ Sweep", () => {
    const rules = makeRules("province", "relocatable_extension");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("province", "relocatable_extension", "hegemony"),
      phase: "opposing_search",
    };

    const space = buildLegalActionSpace(obs, rules);
    const all = space.enumerate();
    const sweeps = all.filter((a) => a.type === "hq.sweep");

    // Hegemony has military in env_1_a, env_2_a, env_3_a -> ALL 3 environs must have hq.sweep legal
    // regardless of actual HQ location or planet_1 exclusion!
    assert.equal(sweeps.length, 3);
    assert.deepEqual(
      sweeps.map((s) => s.data?.["environId"]),
      ["env_1_a", "env_2_a", "env_3_a"],
    );

    const cats = space.categories();
    assert.ok(cats.some((c) => c.category === "hq.sweep" && c.count === 3));
    const sampled = space.sample(deriveDecisionRng("sample-seed", 1, 1));
    assert.equal(space.contains(sampled), true);
  });

  it("meets Simulation-Mode Throughput Gate: step() median <= 30 µs (T1-T2) and <= 75 µs (T3) across >= 500 rollouts", () => {
    const measureMedianUs = (tier: RulesTier, hqMode: HqMode, planetCount: number): number => {
      const rules = makeRules(tier, hqMode);
      const obs = makeObservedFixture(tier, hqMode, "insurgent", planetCount);
      const rng = deriveDecisionRng("perf-seed", 1, 1);
      const baseSim = determinize(obs, rules, {}, rng);
      const chance = new RngChanceSource(rng.fork("perf"));
      const actions = [
        { type: "ops.move", data: { unitId: "u_insurgent_1", toEnvironId: "env_1_b" } },
        { type: "ops.move", data: { unitId: "u_insurgent_1", toEnvironId: "env_1_a" } },
        { type: "combat.declare", data: { environId: "env_2_a" } },
        { type: "advance_phase", data: { fromPhase: "movement" } },
      ];

      // Warmup JIT
      let warm = baseSim;
      for (let i = 0; i < 100; i += 1) {
        warm = step(warm, actions[i % actions.length]!, chance).state;
      }

      const samplesUs: number[] = [];
      let cur = baseSim;
      for (let i = 0; i < 600; i += 1) {
        const action = actions[i % actions.length]!;
        const t0 = performance.now();
        const res = step(cur, action, chance);
        const t1 = performance.now();
        cur = res.terminal ? baseSim : res.state;
        samplesUs.push((t1 - t0) * 1000);
      }

      samplesUs.sort((a, b) => a - b);
      return samplesUs[Math.floor(samplesUs.length / 2)]!;
    };

    const t1MedianUs = measureMedianUs("star_system", "disabled", 3);
    const t2MedianUs = measureMedianUs("province", "relocatable_extension", 6);
    const t3MedianUs = measureMedianUs("galactic", "relocatable_extension", 18);

    assert.ok(
      t1MedianUs <= 30,
      `Tier 1 step() median ${t1MedianUs.toFixed(2)} µs exceeded 30 µs gate`,
    );
    assert.ok(
      t2MedianUs <= 30,
      `Tier 2 step() median ${t2MedianUs.toFixed(2)} µs exceeded 30 µs gate`,
    );
    assert.ok(
      t3MedianUs <= 75,
      `Tier 3 step() median ${t3MedianUs.toFixed(2)} µs exceeded 75 µs gate`,
    );
  });

  it("P1 regression: buildLegalActionSpace() on live minimal-sandbox PlayerSession (setup.placeForces) submits cleanly via submitSessionDecision()", async () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const scenarioId = campaign.scenarios[0]!.id;
    const { host } = createStarSystemSession(campaign, scenarioId, "live-legal-space-seed");

    const hegSession = host.createPlayerSession("hegemony");
    const activeReq = await hegSession.getActiveDecision();
    assert.ok(activeReq !== null, "Expected initial Hegemony active decision");
    assert.equal(activeReq.kind, "setup.placeForces");

    const obs = await hegSession.getSnapshot();
    const roleView = host.getRoleView("hegemony");
    const rules: PublicRules = {
      rulesHash: "live_minimal_sandbox",
      ruleset: roleView.catalog.ruleset,
      catalog: roleView.catalog,
    };

    const space = buildLegalActionSpace(obs, rules, activeReq);
    const actions = space.enumerate();
    assert.ok(actions.length > 0);
    // Must NEVER emit synthetic advance_phase when an authoritative prompt is active
    assert.equal(actions.some((a) => a.type === "advance_phase"), false);
    assert.equal(actions[0]!.type, "setup.placeForces");

    const submitRes = await hegSession.submitDecision({
      decisionToken: activeReq.decisionToken,
      action: {
        kind: actions[0]!.type as typeof activeReq.kind,
        payload: actions[0]!.data ?? {},
      },
    });
    assert.equal(submitRes.ok, true, `Expected authoritative acceptance, got: ${JSON.stringify(submitRes)}`);

    // Also verify wrapLegacyLegalActionSet enumerates composed ActionBuilders cleanly
    const intentKernel = createIntentKernel();
    const nextRoleView = host.getRoleView("insurgent");
    if (nextRoleView.observed.visiblePrompts && nextRoleView.observed.visiblePrompts.length > 0) {
      const prompt = nextRoleView.observed.visiblePrompts[0]!;
      const legalSet = intentKernel.legalFor(nextRoleView.observed, prompt, nextRoleView.catalog);
      const wrapped = wrapLegacyLegalActionSet(legalSet);
      assert.ok(wrapped.enumerate().length > 0);
    }
  });

  it("P2 regression: preserves the 4-player-turn Galactic cycle (slots 1->2->3->4->Turn 2 slot 1) with monotonic playerTurnOrdinal", () => {
    const rules = makeRules("galactic", "relocatable_extension");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("galactic", "relocatable_extension", "insurgent", 3),
      turn: 1,
      phase: "active_missions",
      activeTurnRole: "insurgent",
    };
    const rng = deriveDecisionRng("gal-cycle-seed", 1, 1);
    let sim: SimState = determinize(obs, rules, {}, rng);
    const chance = new RngChanceSource(rng.fork("gal"));

    assert.equal(sim.galactic?.turnSlot, 1);
    assert.equal(sim.galactic?.playerTurnOrdinal, 1);
    assert.equal(sim.turn, 1);
    assert.equal(sim.activeTurnRole, "insurgent");

    // End of PT1 (slot 1) -> PT2 (slot 2, hegemony, SAME turn 1)
    sim = step(sim, { type: "advance_phase" }, chance).state;
    assert.equal(sim.turn, 1);
    assert.equal(sim.galactic?.turnSlot, 2);
    assert.equal(sim.galactic?.playerTurnOrdinal, 2);
    assert.equal(sim.activeTurnRole, "hegemony");

    // Advance through PT2 phases + mid_turn_checkpoint -> PT3 (slot 3, insurgent, SAME turn 1)
    let guard = 0;
    while (sim.galactic?.turnSlot === 2 && guard < 20) {
      sim = step(sim, { type: "advance_phase" }, chance).state;
      guard += 1;
    }
    assert.equal(sim.turn, 1);
    assert.equal(sim.galactic?.turnSlot, 3);
    assert.equal(sim.galactic?.playerTurnOrdinal, 3);
    assert.equal(sim.activeTurnRole, "insurgent");

    // Advance through PT3 phases -> PT4 (slot 4, hegemony, SAME turn 1)
    guard = 0;
    while (sim.galactic?.turnSlot === 3 && guard < 20) {
      sim = step(sim, { type: "advance_phase" }, chance).state;
      guard += 1;
    }
    assert.equal(sim.turn, 1);
    assert.equal(sim.galactic?.turnSlot, 4);
    assert.equal(sim.galactic?.playerTurnOrdinal, 4);
    assert.equal(sim.activeTurnRole, "hegemony");

    // Advance through PT4 phases + end_of_turn_checkpoint -> Turn 2, slot 1 (insurgent, ordinal 5)
    guard = 0;
    while (sim.galactic?.turnSlot === 4 && guard < 20) {
      sim = step(sim, { type: "advance_phase" }, chance).state;
      guard += 1;
    }
    assert.equal(sim.turn, 2);
    assert.equal(sim.galactic?.turnSlot, 1);
    assert.equal(sim.galactic?.playerTurnOrdinal, 5);
    assert.equal(sim.activeTurnRole, "insurgent");
  });

  it("P2 regression: evaluates terminal rollout outcome from victorySchedule matching authoritative evaluateTurnLimitVictory()", () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const scenarioId = campaign.scenarios[0]!.id;
    const { host } = createStarSystemSession(campaign, scenarioId, "victory-parity-seed");

    const rawState = host.getStateSnapshot();
    assert.ok(rawState.board !== undefined);

    // Mutate a copy of the authoritative state into a final-turn Insurgent-winning board
    const winningPlanets: Record<string, typeof rawState.board.planets[string]> = {};
    for (const [pid, planet] of Object.entries(rawState.board.planets)) {
      winningPlanets[pid] = {
        ...planet,
        controlState: "insurgent_controlled",
      };
    }
    const finalAuthState: GameState = {
      ...rawState,
      turn: rawState.board.turnLimit,
      phase: "interphase",
      activeTurnRole: "hegemony",
      board: {
        ...rawState.board,
        planets: winningPlanets,
        intelObjective: { insurgent: true, hegemony: false },
      },
    };

    const compiled = compileRuleset(DEFAULT_STAR_SYSTEM_RULESET_CONFIG);
    const authOutcome = evaluateTurnLimitVictory(finalAuthState, {
      campaign,
      ruleset: compiled,
    });
    assert.equal(authOutcome.winner, "insurgent");

    // Determinize matching final-turn observation and step past turn limit
    const roleView = host.getRoleView("insurgent");
    const rules: PublicRules = {
      rulesHash: compiled.fingerprint,
      ruleset: compiled.config,
      catalog: roleView.catalog,
    };
    const obsFinal: ObservedStateV2 = {
      ...host.getObservedStateV2("insurgent"),
      turn: rawState.board.turnLimit,
      turnLimit: rawState.board.turnLimit,
      phase: "interphase",
      activeTurnRole: "hegemony",
      intelObjective: { insurgent: true, hegemony: false },
      planets: host.getObservedStateV2("insurgent").planets.map((p) => ({
        ...p,
        controlState: "insurgent_controlled",
        actualController: "insurgent",
      })),
    };

    const rng = deriveDecisionRng("victory-fm-seed", 1, 1);
    const sim = determinize(obsFinal, rules, {}, rng);
    const res = step(sim, { type: "advance_phase" }, new RngChanceSource(rng.fork("v")));

    assert.equal(res.terminal, true);
    assert.ok(res.outcome !== null);
    assert.equal(res.outcome.winner, authOutcome.winner);
    assert.equal(res.outcome.finalVp.insurgent, authOutcome.insurgentVp);
  });

  it("P2 regression: reapplies operative possession privacy when projecting an Insurgent SimState for Hegemony", () => {
    const rules = makeRules("star_system", "disabled");
    const insObs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
      planets: [
        {
          id: "planet_1",
          controlState: "hegemony_controlled",
          actualController: "hegemony",
          loyalty: 1,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_1_a",
              planetId: "planet_1",
              military: [],
              operatives: [
                {
                  id: "op_ins_1",
                  role: "insurgent",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: ["secret_cloak_01"],
                  possessionCount: 1,
                  transportId: null,
                  guardedById: null,
                },
              ],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "not_eligible",
            },
          ],
        },
      ],
    };

    const rng = deriveDecisionRng("privacy-proj-seed", 1, 1);
    const sim = determinize(insObs, rules, {}, rng);

    // Owner view keeps possessions visible
    const projIns = projectSimStateForSide(sim, "insurgent", rules);
    assert.deepEqual(projIns.planets[0]!.environs[0]!.operatives[0]!.ownedPossessionIds, ["secret_cloak_01"]);
    assert.equal(projIns.planets[0]!.environs[0]!.operatives[0]!.possessionCount, 1);

    // Opponent (Hegemony) view MUST strip ownedPossessionIds and possessionCount
    const projHeg = projectSimStateForSide(sim, "hegemony", rules);
    assert.equal(projHeg.planets[0]!.environs[0]!.operatives[0]!.ownedPossessionIds, null);
    assert.equal(projHeg.planets[0]!.environs[0]!.operatives[0]!.possessionCount, null);
  });
});
