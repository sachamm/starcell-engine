import { applyMissionEffects, expireStatModifiers } from "../../engine/rules/forward-model/mission-event.js";
import { OPERATIVE_CRT_COLUMNS } from "../../engine/rules/tables/operative-crt.js";
import { CREATURE_SOAK_FIXTURES } from "../support/creature-soak-fixtures.js";
import { createTestCampaign } from "./effects/test-helpers.js";
import { projectPromptContext } from "../../engine/core/projection/prompts.js";
import assert from "node:assert/strict";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { deriveDecisionRng } from "../../engine/ai/v2/rng.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG, type HqMode, type RulesTier } from "../../engine/core/config.js";
import type { ObservedStateV2 } from "../../engine/core/observation.js";
import { computeActualController } from "../../engine/core/projection/board.js";
import type { GameState } from "../../engine/core/state.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { createStarSystemSession } from "../../engine/rules/star-system.js";
import { validateDeclareTaxation } from "../../engine/rules/galactic/economy.js";
import type { GalacticState } from "../../engine/rules/galactic/types.js";
import { evaluateGalacticVictory } from "../../engine/rules/galactic/victory.js";
import { computePlanetTaxation } from "../../engine/rules/queries/galactic-queries.js";
import { lookupSearchCell } from "../../engine/rules/tables/search.js";
import { computeInsurgentVp, evaluateInstantVictory, evaluateTurnLimitVictory } from "../../engine/rules/victory.js";
import { compileRuleset } from "../../engine/rules/compile.js";
import { createIntentKernel } from "../../engine/rules/legal/index.js";
import { validateRoleSelection } from "../../engine/rules/military/loss-allocation.js";
import { handleHqInitiateRelocation } from "../../engine/rules/hq/decisions.js";
import { createInitialHqState } from "../../engine/rules/hq/relocatable.js";
import { ws3bDomainModule } from "../../engine/rules/missions/module.js";
import {
  buildLegalActionSpace,
  determinize,
  EnumeratingChanceSource,
  evaluateForwardModelVictory,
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

function fireAtMove(rules: PublicRules, state: SimState, action: Parameters<typeof step>[1], chance: Parameters<typeof step>[2]) {
  const offered = step(state, action, EnumeratingChanceSource.withFixedChoices([])).state;
  assert.equal(offered.activeDecisionKind, "base.fire");
  assert.equal(offered.activeDecisionOwnerRole, "hegemony");
  const fired = step(offered, { type: "base.fire", data: { fire: true } }, chance);
  if (fired.state.activeDecisionKind !== "loss.allocateTransit") return fired;
  const view = projectSimStateForSide(fired.state, "insurgent", rules);
  const allocated = step(fired.state, buildLegalActionSpace(view, rules).enumerate()[0]!, chance);
  return { ...allocated, events: [...fired.events, ...allocated.events] };
}

function resolveBattle(rules: PublicRules, state: SimState, action: Parameters<typeof step>[1], chance: Parameters<typeof step>[2]) {
  let result = step(state, action, chance);
  for (let i = 0; i < 2 && result.state.activeDecisionKind === "loss.allocate"; i++) {
    const view = projectSimStateForSide(result.state, result.state.activeDecisionOwnerRole!, rules);
    const next = step(result.state, buildLegalActionSpace(view, rules).enumerate()[0]!, chance);
    result = { ...next, events: [...result.events, ...next.events] };
  }
  return result;
}

function searchWithoutItems(state: SimState, action: Parameters<typeof step>[1], chance: Parameters<typeof step>[2]) {
  const pending = step(state, action, EnumeratingChanceSource.withFixedChoices([]));
  assert.equal(pending.state.activeDecisionKind, "search.respond");
  return step(pending.state, { type: "search.respond", data: { declaredItemIds: [] } }, chance);
}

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
    ...(tier === "galactic"
      ? {
          turnSlot: (viewerRole === "insurgent" ? 1 : 2) as 1 | 2 | 3 | 4,
          playerTurnOrdinal: viewerRole === "insurgent" ? 5 : 6,
        }
      : {}),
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

/** An Insurgent operative choosing a posture against a Hegemony attacker, plus any extra operatives. */
function combatObservation(
  viewerRole: "insurgent" | "hegemony",
  insurgent: Record<string, unknown> = {},
  others: readonly { id: string; role: "insurgent" | "hegemony"; [key: string]: unknown }[] = [],
): ObservedStateV2 {
  const base = makeObservedFixture("star_system", "disabled", viewerRole);
  const operative = (extra: { id: string; role: "insurgent" | "hegemony"; [key: string]: unknown }) => ({
    environId: "env_1_a", lane: "mission_stack", wounds: 0, detected: true, actedThisTurn: false,
    disabledThisPhase: false, transportId: null, guardedById: null,
    ...(extra.role === viewerRole ? { ownedPossessionIds: [], possessionCount: 0 }
      : { ownedPossessionIds: null, possessionCount: null }),
    ...extra,
  });
  const operatives = [{ id: "ins", role: "insurgent" as const, ...insurgent },
    { id: "heg", role: "hegemony" as const }, ...others].map(operative);
  return {
    ...base, phase: "search", activeTurnRole: "hegemony", activeDecisionKind: "opcombat.posture",
    operativeCombatContext: { environId: "env_1_a", attackerIds: ["heg"], defenderIds: ["ins"], round: 1,
      mode: "hand_to_hand", objective: "kill", source: "operatives" },
    planets: base.planets.map(p => ({ ...p, environs: p.environs.map(e =>
      e.id === "env_1_a" ? { ...e, operatives: operatives as never } : e) })),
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

  it("samples hidden HQ sites only from eligible, unexcluded environs", () => {
    const obs = makeObservedFixture("province", "relocatable_extension", "hegemony", 4);
    const base = makeRules("province", "relocatable_extension");
    const rules: PublicRules = { ...base, catalog: { ...base.catalog, populationHomeworldIds: ["planet_3"],
      systems: obs.planets.map(p => ({ id: "sys_" + p.id, hqForbidden: p.id === "planet_4",
        planets: [{ id: p.id, environs: p.environs.map(e => ({
          id: e.id, isHqEligible: e.id !== "env_2_a",
        })) }] })) as never } };
    for (let seed = 1; seed <= 8; seed++) {
      const sim = determinize(obs, rules, {}, deriveDecisionRng("hidden-hq", seed, 1));
      assert.equal(sim.hq.locationEnvironId, "env_2_b");
      assert.equal(sim.hq.locationPlanetId, "planet_2");
    }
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

    const placed = step(determinize(obs, rules, {}, deriveDecisionRng("setup", 1, 1)), actions[0]!,
      EnumeratingChanceSource.withFixedChoices([])).state;
    assert.equal(placed.turn, obs.turn);
    assert.equal(placed.phase, obs.phase);
    assert.equal(placed.activeDecisionKind, "setup.placeForces");
    assert.equal(placed.activeDecisionOwnerRole, "insurgent");
    assert.ok(obs.setupPool?.length);
    assert.ok(Object.keys(placed.units).length);
    const submitRes = await hegSession.submitDecision({
      decisionToken: activeReq.decisionToken,
      action: {
        kind: actions[0]!.type as typeof activeReq.kind,
        payload: actions[0]!.data ?? {},
      },
    });
    assert.equal(submitRes.ok, true, `Expected authoritative acceptance, got: ${JSON.stringify(submitRes)}`);

    const livePlaced = await hegSession.getSnapshot();
    for (const area of livePlaced.planets.flatMap(p => p.environs)) {
      const simulated = placed.environs[area.id]!;
      assert.deepEqual(simulated.operatives.filter(op => op.role === "hegemony").map(op => op.id).sort(),
        area.operatives.filter(op => op.role === "hegemony").map(op => op.id).sort());
      assert.deepEqual(simulated.unitIds.filter(id => placed.units[id]?.role === "hegemony").sort(),
        area.military.flatMap(m => m.role === "hegemony" && m.kind === "revealed_unit" ? [m.unitId] : []).sort());
    }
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
      turnSlot: 1,
      playerTurnOrdinal: 1,
      phase: "end_of_player_turn",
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

  it("5068291879: preserves military concealment for owned units when projecting SimState to the opposing role", () => {
    const rules = makeRules("star_system", "disabled");
    const hegObs = makeObservedFixture("star_system", "disabled", "hegemony", 1);
    const rng = deriveDecisionRng("conceal-own-units-seed", 1, 1);
    const sim = determinize(hegObs, rules, {}, rng);

    // Owner (Hegemony) still sees its own unit as revealed_unit (Projection Consistency)
    const projHeg = projectSimStateForSide(sim, "hegemony", rules);
    assert.deepEqual(projHeg, hegObs);

    // Opponent (Insurgent) MUST see Hegemony's unrevealed unit as concealed_stack, NOT revealed_unit
    const projIns = projectSimStateForSide(sim, "insurgent", rules);
    const envMilitary = projIns.planets[0]!.environs[0]!.military;
    assert.equal(
      envMilitary.some((m) => m.kind === "revealed_unit" && m.role === "hegemony"),
      false,
      "Unrevealed Hegemony unit must not leak as revealed_unit to Insurgent",
    );
    assert.equal(
      envMilitary.some((m) => m.kind === "concealed_stack" && m.role === "hegemony" && m.count === 1),
      true,
      "Unrevealed Hegemony unit must project as concealed_stack to Insurgent",
    );
  });

  it("5068291882: carries actual Galactic turnSlot (PT4) into determinize() so advancing ends the Game Turn", () => {
    const rules = makeRules("galactic", "relocatable_extension");
    const pt4Obs: ObservedStateV2 = {
      ...makeObservedFixture("galactic", "relocatable_extension", "hegemony", 2),
      turn: 1,
      turnSlot: 4,
      playerTurnOrdinal: 4,
      phase: "end_of_turn_checkpoint",
      activeTurnRole: "hegemony",
    };

    const rng = deriveDecisionRng("gal-pt4-seed", 1, 1);
    const sim = determinize(pt4Obs, rules, {}, rng);
    assert.equal(sim.galactic?.turnSlot, 4);
    assert.equal(sim.galactic?.playerTurnOrdinal, 4);

    // Advancing past PT4 end_of_turn_checkpoint MUST advance to Turn 2, slot 1 (ordinal 5)
    const res = step(sim, { type: "advance_phase" }, new RngChanceSource(rng.fork("pt4")));
    assert.equal(res.state.turn, 2);
    assert.equal(res.state.galactic?.turnSlot, 1);
    assert.equal(res.state.galactic?.playerTurnOrdinal, 5);
    assert.equal(res.state.activeTurnRole, "insurgent");
  });

  it("5068291886: resolves rollout combat via strength-ratio CRT (5:1 vs 1:5 strong expected casualty differentiation)", () => {
    const rules = makeRules("star_system", "disabled");
    const enumerator = new EnumeratingChanceSource();

    const makeCombatSim = (insStrength: number, hegStrength: number): SimState => {
      const obs: ObservedStateV2 = {
        ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
        phase: "military_combat",
        activeTurnRole: "insurgent",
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
                military: [
                  ...Array.from({ length: insStrength }, (_, i) => ({
                    kind: "revealed_unit" as const,
                    unitId: `u_ins_${i}`,
                    templateId: "tpl_ins_militia",
                    role: "insurgent" as const,
                    environCombat: 1,
                    mobile: true,
                  })),
                  ...Array.from({ length: hegStrength }, (_, i) => ({
                    kind: "revealed_unit" as const,
                    unitId: `u_heg_${i}`,
                    templateId: "tpl_heg_garrison",
                    role: "hegemony" as const,
                    environCombat: 1,
                    mobile: false,
                  })),
                ],
                operatives: [],
                missionGroups: [],
                hasInsurgentCamp: false,
                reactionStatus: "available",
              },
            ],
          },
        ],
      };
      return determinize(obs, rules, {}, deriveDecisionRng("crt-seed", 1, 1));
    };

    const expectedDefenderLoss = (sim: SimState): number => {
      const initHeg = Object.values(sim.units).filter((u) => u.role === "hegemony").length;
      const branches = enumerator.enumerateBranches((ch) =>
        resolveBattle(rules, sim, { type: "combat.declare", data: { environId: "env_1_a", attack: true } }, ch),
      );
      return branches.reduce((acc, b) => {
        const remHeg = Object.values(b.result.state.units).filter((u) => u.role === "hegemony").length;
        return acc + b.probability * (initHeg - remHeg);
      }, 0);
    };

    const lossAt5to1 = expectedDefenderLoss(makeCombatSim(5, 1));
    const lossAt1to5 = expectedDefenderLoss(makeCombatSim(1, 5));

    // At 5:1 odds, defender (strength 1) suffers >= 3 loss points on every die roll -> expected loss = 1.0 (100% eliminated)
    // At 1:5 odds, defender suffers 0 loss on dice 1..4 and 1 loss on dice 5..6 -> expected loss ~ 0.333
    assert.ok(
      lossAt5to1 > lossAt1to5 + 0.5,
      `Expected strong CRT differentiation: 5:1 defender loss (${lossAt5to1.toFixed(3)}) vs 1:5 (${lossAt1to5.toFixed(3)})`,
    );
  });

  it("5068291889: rechecks relocation destination at checkpoint; Hegemony occupation retains origin, applies interruption cooldown, and consumes 0 arrival rolls", () => {
    const rules = makeRules("galactic", "relocatable_extension");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("galactic", "relocatable_extension", "insurgent", 2),
      turn: 1,
      turnSlot: 2,
      playerTurnOrdinal: 2,
      phase: "end_of_player_turn",
      activeTurnRole: "hegemony",
      hq: {
        mode: "relocatable_extension",
        role: "insurgent",
        locationEnvironId: "env_1_b",
        locationPlanetId: "planet_1",
        hqRevealed: false,
        destroyed: false,
        inTransitDestinationPlanetId: "planet_2",
        cooldownRemainingPlayerTurns: 7,
        privateBalance: 6,
      },
    };

    const rng = deriveDecisionRng("hq-recheck-seed", 1, 1);
    // env_2_a has a Hegemony concealed/revealed military stack in makeObservedFixture!
    const sim = determinize(
      obs,
      rules,
      {
        hqInTransitDestinationEnvironId: "env_2_a",
        hqInTransitDestinationPlanetId: "planet_2",
      },
      rng,
    );

    // Track whether ANY arrival chance roll is requested
    let chanceCalls = 0;
    const spyChance = {
      resolve<T>(node: import("../../engine/rules/forward-model/types.js").ChanceNode<T>): T {
        chanceCalls += 1;
        return node.outcomes[0]!.value;
      },
    };

    // Advance from active_missions -> mid_turn_checkpoint (triggers destination recheck!)
    const res = step(sim, { type: "advance_phase" }, spyChance);
    assert.equal(chanceCalls, 0, "Failed destination recheck MUST consume ZERO arrival chance rolls");
    assert.equal(res.state.hq.locationEnvironId, "env_1_b", "HQ must remain at origin environ");
    assert.equal(res.state.hq.inTransitDestinationEnvironId, null, "Transit must be cleared");
    assert.equal(
      res.state.hq.cooldownRemainingPlayerTurns,
      4,
      "Galactic interruption cooldown must be set to 4 at checkpoint before end-of-Player-Turn decrement",
    );

    // Next step ends PT2 -> end-of-Player-Turn decrement reduces cooldown 4 -> 3
    const resEndPt2 = step(res.state, { type: "advance_phase" }, spyChance);
    assert.equal(resEndPt2.state.hq.cooldownRemainingPlayerTurns, 3);
  });

  it("5068342925: preserves eliminated-operative VP scoring through determinize() matching authoritative computeInsurgentVp()", () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const scenarioId = campaign.scenarios[0]!.id;
    const { host } = createStarSystemSession(campaign, scenarioId, "elim-vp-parity-seed");

    const rawState = host.getStateSnapshot();
    assert.ok(rawState.board !== undefined);

    // Put 1 planet in insurgent_controlled (9 VP) and eliminate 3 Hegemony operatives (+3 VP = 12 VP >= threshold)
    const planetEntries = Object.entries(rawState.board.planets);
    const updatedPlanets: Record<string, typeof rawState.board.planets[string]> = {};
    for (let i = 0; i < planetEntries.length; i += 1) {
      const [pid, planet] = planetEntries[i]!;
      updatedPlanets[pid] = {
        ...planet,
        controlState: i === 0 ? "insurgent_controlled" : "hegemony_controlled",
        loyalty: 0,
      };
    }

    let eliminatedCount = 0;
    const updatedOperatives: Record<string, typeof rawState.board.operatives[string]> = {};
    for (const [oid, op] of Object.entries(rawState.board.operatives)) {
      if (op.role === "hegemony" && eliminatedCount < 3) {
        eliminatedCount += 1;
        updatedOperatives[oid] = { ...op, environId: null, lane: "eliminated" };
      } else {
        updatedOperatives[oid] = op;
      }
    }
    assert.ok(eliminatedCount >= 3, "Expected at least 3 Hegemony operatives in minimal-sandbox");

    const authState: GameState = {
      ...rawState,
      turn: rawState.board.turnLimit,
      phase: "interphase",
      activeTurnRole: "hegemony",
      board: {
        ...rawState.board,
        planets: updatedPlanets,
        operatives: updatedOperatives,
        intelObjective: { insurgent: false, hegemony: false },
      },
    };

    const compiled = compileRuleset(DEFAULT_STAR_SYSTEM_RULESET_CONFIG);
    const expectedVp = computeInsurgentVp(authState, { campaign, ruleset: compiled });

    const roleView = host.getRoleView("insurgent");
    const rules: PublicRules = {
      rulesHash: compiled.fingerprint,
      ruleset: compiled.config,
      catalog: roleView.catalog,
    };

    const obs: ObservedStateV2 = {
      ...host.getObservedStateV2("insurgent"),
      turn: rawState.board.turnLimit,
      turnLimit: rawState.board.turnLimit,
      phase: "interphase",
      activeTurnRole: "hegemony",
      intelObjective: { insurgent: false, hegemony: false },
      eliminatedOperativesByRole: { insurgent: 0, hegemony: eliminatedCount },
      planets: host.getObservedStateV2("insurgent").planets.map((p, idx) => ({
        ...p,
        controlState: idx === 0 ? "insurgent_controlled" : "hegemony_controlled",
        actualController: idx === 0 ? "insurgent" : "hegemony",
        loyalty: 0,
      })),
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("elim-vp-fm-seed", 1, 1));
    assert.deepEqual(projectSimStateForSide(sim, "insurgent", rules).eliminatedOperativesByRole, {
      insurgent: 0,
      hegemony: eliminatedCount,
    });
    const outcome = evaluateForwardModelVictory(sim, "turn_limit_vp");
    assert.equal(outcome.finalVp.insurgent, expectedVp);
    assert.equal(outcome.winner, expectedVp >= rules.catalog.victorySchedule.vpThreshold ? "insurgent" : "hegemony");
  });

  it("5068342930: records immutable hq_confirmed fact on successful HQ sweep without leaking live disclosure flag", () => {
    const rules = makeRules("province", "relocatable_extension");
    const hegObs: ObservedStateV2 = {
      ...makeObservedFixture("province", "relocatable_extension", "hegemony", 2),
      phase: "opposing_search",
    };

    const sim = determinize(
      hegObs,
      rules,
      { hqLocationEnvironId: "env_2_a", hqLocationPlanetId: "planet_2", hqRevealed: false },
      deriveDecisionRng("hq-sweep-fact-seed", 1, 1),
    );

    // Force die roll = 1 (index 0) so HQ sweep succeeds deterministically on the Search Table (die <= threshold)
    const forcedSuccessChance = EnumeratingChanceSource.withFixedChoices([0]);
    const res = step(sim, { type: "hq.sweep", data: { environId: "env_2_a", mode: "military", searchValue: 4, hidingValue: 2 } }, forcedSuccessChance);
    assert.equal(res.events[0]!.kind, "hq.swept");

    const projectedHeg = projectSimStateForSide(res.state, "hegemony", rules);
    assert.equal(projectedHeg.hq.mode, "relocatable_extension");
    if (projectedHeg.hq.mode === "relocatable_extension" && projectedHeg.hq.role === "hegemony") {
      assert.equal("hqRevealed" in projectedHeg.hq, false);
      const confirmed = projectedHeg.hq.immutableFacts.find(
        (f) => f.kind === "hq_confirmed" && f.environId === "env_2_a",
      );
      assert.ok(confirmed !== undefined, "Expected immutable hq_confirmed fact for env_2_a");
    }
  });

  it("5068342933: excludes immobile units from buildLegalActionSpace() and leaves them unmoved in step()", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "hegemony", 1),
      phase: "movement",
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
              military: [
                {
                  kind: "revealed_unit",
                  unitId: "u_garrison_immobile",
                  templateId: "tpl_heg_garrison",
                  role: "hegemony",
                  environCombat: 3,
                  mobile: false,
                },
              ],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
            {
              id: "env_1_b",
              planetId: "planet_1",
              military: [],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "not_eligible",
            },
          ],
        },
      ],
    };

    const space = buildLegalActionSpace(obs, rules);
    const moveActions = space.enumerate().filter((a) => a.type === "ops.move");
    assert.equal(moveActions.length, 0, "Immobile garrison must produce zero ops.move actions");

    const sim = determinize(obs, rules, {}, deriveDecisionRng("immobile-step-seed", 1, 1));
    const res = step(
      sim,
      { type: "ops.move", data: { unitId: "u_garrison_immobile", destinationEnvironId: "env_1_b" } },
      new RngChanceSource(deriveDecisionRng("immobile-step-seed", 2, 1)),
    );
    assert.equal(res.state.units["u_garrison_immobile"]!.environId, "env_1_a");
    assert.equal(res.events.length, 0);
  });

  it("5068342935: advances authoritative Province phases within the same player turn (active_healing, hq_transit_init, orbit_reorganization)", () => {
    const rules = makeRules("province", "relocatable_extension");
    const rng = deriveDecisionRng("prov-fsm-seed", 1, 1);
    const chance = new RngChanceSource(rng.fork("p"));

    // 1. Insurgent active_healing -> stays Insurgent, advances to interplanetary_movement
    const simHeal = determinize(
      {
        ...makeObservedFixture("province", "relocatable_extension", "insurgent", 1),
        phase: "active_healing",
        activeTurnRole: "insurgent",
      },
      rules,
      {},
      rng,
    );
    const afterHeal = step(simHeal, { type: "advance_phase" }, chance).state;
    assert.equal(afterHeal.activeTurnRole, "insurgent");
    assert.equal(afterHeal.phase, "interplanetary_movement");

    // 2. Insurgent hq_transit_init -> stays Insurgent, advances to character_movement
    const simHqInit = determinize(
      {
        ...makeObservedFixture("province", "relocatable_extension", "insurgent", 1),
        phase: "hq_transit_init",
        activeTurnRole: "insurgent",
      },
      rules,
      {},
      rng,
    );
    const afterHqInit = step(simHqInit, { type: "advance_phase" }, chance).state;
    assert.equal(afterHqInit.activeTurnRole, "insurgent");
    assert.equal(afterHqInit.phase, "character_movement");

    // 3. Insurgent orbit_reorganization -> stays Insurgent, advances to opposing_search
    const simOrbit = determinize(
      {
        ...makeObservedFixture("province", "relocatable_extension", "insurgent", 1),
        phase: "orbit_reorganization",
        activeTurnRole: "insurgent",
      },
      rules,
      {},
      rng,
    );
    const afterOrbit = step(simOrbit, { type: "advance_phase" }, chance).state;
    assert.equal(afterOrbit.activeTurnRole, "insurgent");
    assert.equal(afterOrbit.phase, "opposing_search");
  });

  it("5068396438: recomputes planet actualController after moving sole Insurgent unit between Hegemony planets with down PDBs", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 2),
      phase: "movement",
      planets: [
        {
          id: "planet_1",
          controlState: "hegemony_controlled",
          actualController: "neither",
          loyalty: 0,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "down",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_1_a",
              planetId: "planet_1",
              military: [
                {
                  kind: "revealed_unit",
                  unitId: "u_ins_sole",
                  templateId: "tpl_ins_militia",
                  role: "insurgent",
                  environCombat: 2,
                  mobile: true,
                },
              ],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
        {
          id: "planet_2",
          controlState: "hegemony_controlled",
          actualController: "hegemony",
          loyalty: 0,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "down",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_2_a",
              planetId: "planet_2",
              military: [],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("ctrl-recomp-seed", 1, 1));
    const moved = step(
      sim,
      { type: "ops.move", data: { unitId: "u_ins_sole", destinationEnvironId: "env_2_a" } },
      new RngChanceSource(deriveDecisionRng("ctrl-recomp-seed", 2, 1)),
    ).state;

    const overridden = step(
      { ...sim, tableOverrides: { planetControl: { "hegemony_controlled:down:insurgent_only": "insurgent" } } },
      { type: "ops.move", data: { unitId: "u_ins_sole", destinationEnvironId: "env_2_a" } },
      new RngChanceSource(deriveDecisionRng("ctrl-recomp-seed", 2, 1)),
    );
    assert.equal(overridden.state.planets["planet_2"]!.actualController, "insurgent");

    // Authoritative reference check via computeActualController()
    const authOrigin = computeActualController(
      {
        id: "planet_1",
        controlState: "hegemony_controlled",
        loyalty: 0,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "down",
        popularSurgeEnvironId: null,
        environIds: ["env_1_a"],
      },
      {},
    );
    const authDest = computeActualController(
      {
        id: "planet_2",
        controlState: "hegemony_controlled",
        loyalty: 0,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "down",
        popularSurgeEnvironId: null,
        environIds: ["env_2_a"],
      },
      {
        u_ins_sole: {
          id: "u_ins_sole",
          templateId: "tpl_ins_militia",
          role: "insurgent",
          environId: "env_2_a",
          status: "on_map",
          originEnvironId: "env_1_a",
          movedThisSegment: true,
          reactedThisSegment: false,
          revealed: true,
        },
      },
    );

    assert.equal(moved.planets["planet_1"]!.actualController, authOrigin);
    assert.equal(moved.planets["planet_2"]!.actualController, authDest);
    assert.equal(moved.planets["planet_1"]!.actualController, "hegemony");
    assert.equal(moved.planets["planet_2"]!.actualController, "neither");
  });

  it("5068396444: opens optional combat on successful search.declare", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "hegemony", 1),
      phase: "search",
      activeTurnRole: "insurgent",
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
                  id: "op_heg_searcher",
                  role: "hegemony",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
                {
                  id: "op_ins_target",
                  role: "insurgent",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: true,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: null,
                  possessionCount: null,
                  transportId: null,
                  guardedById: null,
                },
              ],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("search-conseq-seed", 1, 1));
    const forcedChance = EnumeratingChanceSource.withFixedChoices([0]);
    const res = searchWithoutItems(
      sim,
      { type: "search.declare", data: { environId: "env_1_a", searchType: "operative" } },
      forcedChance,
    );

    const searcher = res.state.environs["env_1_a"]!.operatives.find((o) => o.id === "op_heg_searcher")!;
    const target = res.state.environs["env_1_a"]!.operatives.find((o) => o.id === "op_ins_target")!;
    assert.equal(searcher.detected, true, "Operative searcher must become auto-detected");
    assert.equal(target.lane, "mission_stack");
    assert.equal(res.state.activeDecisionKind, "opcombat.engage");
    assert.equal(res.state.activeDecisionOwnerRole, "hegemony");
  });

  it("5068396449: applies natural healing before advancing past turn_end_heal for inactive wounded operatives only", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
      phase: "turn_end_heal",
      activeTurnRole: "insurgent",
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
                  id: "op_inactive_wounded",
                  role: "insurgent",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 2,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
                {
                  id: "op_acted_wounded",
                  role: "insurgent",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 2,
                  detected: false,
                  actedThisTurn: true,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
              ],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("heal-seed", 1, 1));
    const afterHeal = step(
      sim,
      { type: "advance_phase" },
      new RngChanceSource(deriveDecisionRng("heal-seed", 2, 1)),
    ).state;

    const inactive = afterHeal.environs["env_1_a"]!.operatives.find((o) => o.id === "op_inactive_wounded")!;
    const acted = afterHeal.environs["env_1_a"]!.operatives.find((o) => o.id === "op_acted_wounded")!;
    assert.equal(inactive.wounds, 0, "Inactive wounded operative must heal to 0 wounds");
    assert.equal(acted.wounds, 2, "Active operative who actedThisTurn must retain wounds");
  });

  it("5068396452: preserves own activeDecisionKind/activeDecisionOrdinal through determinize() while hiding them from opponent", () => {
    const rules = makeRules("star_system", "disabled");
    const obsWithDecision: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
      hasActiveDecision: true,
      activeDecisionKind: "ops.move",
      activeDecisionOrdinal: 1,
    };

    const sim = determinize(obsWithDecision, rules, {}, deriveDecisionRng("dec-meta-seed", 1, 1));

    // Same-role projection preserves exact activeDecisionKind & activeDecisionOrdinal (Projection Consistency!)
    const sameRoleProj = projectSimStateForSide(sim, "insurgent", rules);
    assert.deepEqual(sameRoleProj, obsWithDecision);
    assert.equal(sameRoleProj.activeDecisionKind, "ops.move");
    assert.equal(sameRoleProj.activeDecisionOrdinal, 1);

    // Opposing-role projection MUST omit both!
    const oppRoleProj = projectSimStateForSide(sim, "hegemony", rules);
    assert.equal(oppRoleProj.activeDecisionKind, undefined);
    assert.equal(oppRoleProj.activeDecisionOrdinal, undefined);
  });

  it("5068456335: evaluates instant victory at rollout checkpoints (scn_spark Insurgent all_planets_controlled at turn_end_heal)", () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const sparkScenario = campaign.scenarios.find((s) => s.id === "scn_spark");
    assert.ok(sparkScenario !== undefined, "Expected scn_spark in minimal-sandbox");

    const { host } = createStarSystemSession(campaign, "scn_spark", "spark-instant-win-seed");
    const rawState = host.getStateSnapshot();
    assert.ok(rawState.board !== undefined);

    // Put ALL planets under insurgent_controlled on Turn 1 (far before turnLimit = 6)
    const allInsPlanets: Record<string, typeof rawState.board.planets[string]> = {};
    for (const [pid, planet] of Object.entries(rawState.board.planets)) {
      allInsPlanets[pid] = { ...planet, controlState: "insurgent_controlled" };
    }
    const authState: GameState = {
      ...rawState,
      turn: 1,
      phase: "turn_end_heal",
      activeTurnRole: "insurgent",
      board: {
        ...rawState.board,
        planets: allInsPlanets,
      },
    };
    const compiled = compileRuleset(DEFAULT_STAR_SYSTEM_RULESET_CONFIG);
    const authOutcome = evaluateInstantVictory(authState, { campaign, ruleset: compiled }, "active_turn");
    assert.ok(authOutcome !== null);
    assert.equal(authOutcome.winner, "insurgent");
    assert.equal(authOutcome.reason, "instant_victory");

    // Determinize matching Turn 1 observation and step at turn_end_heal -> MUST terminate immediately!
    const roleView = host.getRoleView("insurgent");
    const rules: PublicRules = {
      rulesHash: compiled.fingerprint,
      ruleset: compiled.config,
      catalog: roleView.catalog,
    };
    assert.ok(rules.catalog.instantVictory !== undefined, "PublicCatalog must carry scenario instantVictory");

    const obs: ObservedStateV2 = {
      ...host.getObservedStateV2("insurgent"),
      turn: 1,
      turnLimit: 6,
      phase: "turn_end_heal",
      activeTurnRole: "insurgent",
      planets: host.getObservedStateV2("insurgent").planets.map((p) => ({
        ...p,
        controlState: "insurgent_controlled",
        actualController: "insurgent",
      })),
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("spark-fm-seed", 1, 1));
    for (const phase of ["movement", "military_combat", "mission"] as const) {
      const result = step<SimState>({ ...sim, phase }, phase === "movement"
        ? { type: "ops.move", data: { pass: true } } : { type: "advance_phase" },
        EnumeratingChanceSource.withFixedChoices([]));
      assert.equal(result.state.phase, "game_over");
      assert.equal(result.outcome?.winner, "insurgent");
      assert.equal(result.terminal, true);
    }
    const res = step(
      sim,
      { type: "advance_phase" },
      new RngChanceSource(deriveDecisionRng("spark-fm-seed", 2, 1)),
    );
    assert.equal(res.terminal, true, "Rollout must terminate immediately on instant victory");
    assert.ok(res.outcome !== null);
    assert.equal(res.outcome.winner, "insurgent");
    assert.equal(res.outcome.reason, "instant_victory");
  });

  it("offers interplanetary escorts in bound prompts and respects movedEntityIds", () => {
    const rules = makeRules("star_system", "disabled");
    const obs = makeObservedFixture("star_system", "disabled", "insurgent", 2);
    const moves = (movedEntityIds: string[]) => buildLegalActionSpace(obs, rules, {
      kind: "ops.move", context: { movedEntityIds },
    }).enumerate().filter(a => a.data?.["unitId"] === "u_insurgent_1");
    const escort = moves([]).find(a => a.data?.["destinationEnvironId"] === "env_2_a");
    assert.equal(escort?.data?.["mode"], "military_escort");
    assert.deepEqual(escort?.data?.["escortUnitIds"], ["u_insurgent_1"]);
    assert.equal(moves(["u_insurgent_1"]).length, 0);
  });

  it("5068510475: encodes selected mover z in authoritative ops.move payload fields (originEnvironId, destinationEnvironId, escortUnitIds, cohortIds, mode)", async () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const { host } = createStarSystemSession(campaign, "scn_flashpoint", "ops-move-payload-seed");

    // Advance setup until an ops.move prompt is active for either role
    const insSession = host.createPlayerSession("insurgent");
    const hegSession = host.createPlayerSession("hegemony");
    let moveRole: "insurgent" | "hegemony" | null = null;
    for (let i = 0; i < 12; i += 1) {
      const iReq = await insSession.getActiveDecision();
      const hReq = await hegSession.getActiveDecision();
      const req = iReq ?? hReq;
      const role = iReq !== null ? "insurgent" : hReq !== null ? "hegemony" : null;
      if (req === null || role === null) break;
      if (req.kind === "ops.move") {
        moveRole = role;
        break;
      }
      const sess = role === "insurgent" ? insSession : hegSession;
      const payload: Record<string, unknown> =
        req.kind === "setup.placeForces" || req.kind === "setup.assignPossessions"
          ? {}
          : { pass: true };
      const r = await sess.submitDecision({
        decisionToken: req.decisionToken,
        action: { kind: req.kind, payload },
      });
      if (!r.ok) break;
    }
    assert.ok(moveRole !== null, "Expected to reach an ops.move prompt in minimal-sandbox");

    const sess = moveRole === "insurgent" ? insSession : hegSession;
    const activeReq = await sess.getActiveDecision();
    assert.ok(activeReq !== null && activeReq.kind === "ops.move");

    const obs = await sess.getSnapshot();
    const roleView = host.getRoleView(moveRole);
    const rules: PublicRules = {
      rulesHash: "live_ops_move_test",
      ruleset: roleView.catalog.ruleset,
      catalog: roleView.catalog,
    };

    const space = buildLegalActionSpace(obs, rules, activeReq);
    const moveActions = space
      .enumerate()
      .filter((a) => a.type === "ops.move" && a.data?.["mode"] === "military_escort");
    assert.ok(moveActions.length > 0, "Expected at least one mobile unit move action");

    // Pick the LAST unit move (unit z, not unit a) and verify authoritative payload fields
    const chosen = moveActions[moveActions.length - 1]!;
    const chosenUnitId = chosen.data?.["unitId"] as string;
    assert.ok(typeof chosenUnitId === "string");
    assert.deepEqual(chosen.data?.["escortUnitIds"], [chosenUnitId]);
    const passengers = chosen.data?.["passengerIds"] as string[];
    assert.ok(passengers.length > 0);
    assert.deepEqual(chosen.data?.["cohortIds"], [chosenUnitId, ...passengers]);
    assert.ok(moveActions.some(a => a.data?.["unitId"] === chosenUnitId && !a.data?.["passengerIds"]));
    assert.equal(chosen.data?.["mode"], "military_escort");
    assert.ok(typeof chosen.data?.["originEnvironId"] === "string");
    assert.ok(typeof chosen.data?.["destinationEnvironId"] === "string");

    // Submit to live LocalGameHost and verify it executes cleanly without selecting a different unit
    const submitRes = await sess.submitDecision({
      decisionToken: activeReq.decisionToken,
      action: { kind: "ops.move", payload: chosen.data ?? {} },
    });
    assert.equal(submitRes.ok, true, `Live ops.move rejected: ${JSON.stringify(submitRes)}`);
    for (const id of passengers) assert.ok(host.getStateSnapshot().board?.operatives[id]?.movedThisSegment);
    const afterUnit = host.getStateSnapshot().board?.units[chosenUnitId];
    assert.ok(afterUnit !== undefined);
    assert.equal(
      afterUnit.environId === chosen.data?.["destinationEnvironId"] || afterUnit.movedThisSegment,
      true,
      `Expected unit ${chosenUnitId} to have moved to ${String(chosen.data?.["destinationEnvironId"])}`,
    );
  });

  it("keeps the selected battle pending through the attack declaration", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = { ...makeObservedFixture("star_system", "disabled", "insurgent", 2),
      phase: "military_combat", activeTurnRole: "insurgent" };
    const sim = determinize(obs, rules, {}, deriveDecisionRng("combat-order", 1, 1));
    const order = buildLegalActionSpace(obs, rules, { kind: "combat.order",
      context: { eligibleEnvironIds: ["env_1_a", "env_2_a"] } }).enumerate()[1]!;
    const chance = EnumeratingChanceSource.withFixedChoices([]);
    const selected = step(sim, order, chance).state;
    assert.equal(selected.phase, obs.phase);
    assert.equal(selected.activeDecisionKind, "combat.declare");
    const actions = buildLegalActionSpace(projectSimStateForSide(selected, "insurgent", rules), rules).enumerate();
    assert.equal(actions.length, 2);
    assert.ok(actions.every(a => a.type === "combat.declare" && a.data?.["environId"] === "env_2_a"));
    const declined = step(selected, actions.find(a => a.data?.["attack"] === false)!, chance);
    assert.deepEqual(declined.state.phasingDeclinedCombatEnvironIds, ["env_2_a"]);
  });

  it("5068510482: resolves both military combat losses from ONE CRT roll (6 branches, 0 no-casualty branches at 1:1)", () => {
    const rules = makeRules("star_system", "disabled");
    const enumerator = new EnumeratingChanceSource();
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
      phase: "military_combat",
      activeTurnRole: "insurgent",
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
              military: [
                {
                  kind: "revealed_unit",
                  unitId: "u_ins_1",
                  templateId: "tpl_ins_militia",
                  role: "insurgent",
                  environCombat: 1,
                  mobile: true,
                },
                {
                  kind: "revealed_unit",
                  unitId: "u_heg_1",
                  templateId: "tpl_heg_garrison",
                  role: "hegemony",
                  environCombat: 1,
                  mobile: false,
                },
              ],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("single-crt-seed", 1, 1));
    const branches = enumerator.enumerateBranches((ch) =>
      resolveBattle(rules, sim, { type: "combat.declare", data: { environId: "env_1_a", attack: true } }, ch),
    );

    assert.equal(branches.length, 6, "Single CRT roll must yield exactly 6 branches (not 36)");
    const noCasualtyBranches = branches.filter(
      (b) => Object.keys(b.result.state.units).length === 2,
    );
    assert.equal(
      noCasualtyBranches.length,
      0,
      "Unshifted 1:1 CRT column must have ZERO no-casualty branches",
    );
  });

  it("5068510485: tracks movedUnitIds within a movement segment and re-enables movement on the next turn", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
      turn: 1,
      phase: "movement",
      activeTurnRole: "insurgent",
      movedUnitIds: [],
    };
    const rng = deriveDecisionRng("moved-seg-seed", 1, 1);
    const chance = new RngChanceSource(rng.fork("m"));
    let sim = determinize(obs, rules, {}, rng);

    // Move unit A (env_1_a) -> B (env_1_b)
    sim = step(
      sim,
      { type: "ops.move", data: { unitId: "u_insurgent_1", destinationEnvironId: "env_1_b" } },
      chance,
    ).state;
    assert.equal(sim.units["u_insurgent_1"]!.environId, "env_1_b");
    assert.deepEqual(sim.movedUnitIds, ["u_insurgent_1"]);

    // Within the SAME movement phase, B -> A must be ABSENT from buildLegalActionSpace()
    const projAfterMove = projectSimStateForSide(sim, "insurgent", rules);
    const movesAfter = buildLegalActionSpace(projAfterMove, rules)
      .enumerate()
      .filter((a) => a.type === "ops.move" && a.data?.["unitId"] === "u_insurgent_1");
    assert.equal(movesAfter.length, 0, "Already-moved unit must be excluded from LegalActionSpace");

    // And step() MUST reject/no-op attempting B -> A in the same segment
    const retryRes = step(
      sim,
      { type: "ops.move", data: { unitId: "u_insurgent_1", destinationEnvironId: "env_1_a" } },
      chance,
    );
    assert.equal(retryRes.state.units["u_insurgent_1"]!.environId, "env_1_b");
    assert.equal(retryRes.events.length, 0);

    // Advance past movement phase -> movedUnitIds clears so next turn's movement re-enables it
    let nextSim = sim;
    let guard = 0;
    while ((nextSim.turn === 1 || nextSim.phase !== "movement" || nextSim.activeTurnRole !== "insurgent") && guard < 30) {
      nextSim = step(nextSim, { type: "advance_phase" }, chance).state;
      guard += 1;
    }
    assert.equal(nextSim.turn, 2);
    assert.equal(nextSim.phase, "movement");
    assert.deepEqual(nextSim.movedUnitIds, []);
    const nextMoves = buildLegalActionSpace(projectSimStateForSide(nextSim, "insurgent", rules), rules)
      .enumerate()
      .filter((a) => a.type === "ops.move" && a.data?.["unitId"] === "u_insurgent_1");
    assert.ok(nextMoves.length > 0, "Unit must be eligible to move again on Turn 2 movement");
  });

  it("5068566655: consumes combat, search, and taxation opportunities per phase/turn so none can repeat infinitely", () => {
    const rules = makeRules("star_system", "disabled");
    const rng = deriveDecisionRng("consume-guard-seed", 1, 1);

    // 1. Combat consumption: surviving units cannot be re-attacked in the same combat phase
    const combatObs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
      phase: "military_combat",
      activeTurnRole: "insurgent",
      resolvedCombatEnvironIds: [],
    };
    const simC = determinize(combatObs, rules, {}, rng);
    const afterC1 = step(
      simC,
      { type: "combat.declare", data: { environId: "env_1_a", attack: true } },
      EnumeratingChanceSource.withFixedChoices([0]),
    );
    assert.equal(afterC1.events.length, 1);
    assert.deepEqual(afterC1.state.resolvedCombatEnvironIds, ["env_1_a"]);
    // Excluded from LegalActionSpace
    const remainingCombats = buildLegalActionSpace(
      projectSimStateForSide(afterC1.state, "insurgent", rules),
      rules,
    )
      .enumerate()
      .filter((a) => a.type === "combat.declare");
    assert.equal(remainingCombats.length, 0);
    // Repeated combat.declare in step() is a no-op
    const afterC2 = step(
      afterC1.state,
      { type: "combat.declare", data: { environId: "env_1_a", attack: true } },
      EnumeratingChanceSource.withFixedChoices([0]),
    );
    assert.equal(afterC2.events.length, 0);

    // 2. Search consumption: repeated search.declare in the same phase is a no-op
    const searchObs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "hegemony", 1),
      phase: "search",
      resolvedSearchKeys: [],
    };
    const simS = determinize(searchObs, rules, {}, rng);
    const afterS1 = searchWithoutItems(
      simS,
      { type: "search.declare", data: { environId: "env_1_a", searchType: "military", searchValue: 4, hidingValue: 2 } },
      EnumeratingChanceSource.withFixedChoices([5]),
    );
    assert.equal(afterS1.events.length, 1);
    const afterS2 = step(
      afterS1.state,
      { type: "search.declare", data: { environId: "env_1_a", searchType: "military", searchValue: 4, hidingValue: 2 } },
      EnumeratingChanceSource.withFixedChoices([0]),
    );
    assert.equal(afterS2.events.length, 0);

    // 3. Taxation consumption: rejected on Turn 1 and cannot repeat on Turn 2
    const galRules = makeRules("galactic", "relocatable_extension");
    const t1Tax = determinize(
      { ...makeObservedFixture("galactic", "relocatable_extension", "hegemony", 1), turn: 1, phase: "resource_administration" },
      galRules,
      {},
      rng,
    );
    assert.equal(
      step(t1Tax, { type: "galactic.declareTaxation", data: { taxRate: "full" } }, new RngChanceSource(rng)).events.length,
      0,
      "Turn 1 taxation must be rejected",
    );
    const t2Tax = determinize(
      { ...makeObservedFixture("galactic", "relocatable_extension", "hegemony", 1), turn: 2, phase: "resource_administration" },
      galRules,
      {},
      rng,
    );
    const afterTax1 = step(t2Tax, { type: "galactic.declareTaxation", data: { taxRate: "full" } }, new RngChanceSource(rng));
    assert.equal(afterTax1.events.length, 1);
    const afterTax2 = step(afterTax1.state, { type: "galactic.declareTaxation", data: { taxRate: "full" } }, new RngChanceSource(rng));
    assert.equal(afterTax2.events.length, 0, "Repeated taxation in the same turn must be rejected");
  });

  it("5068566663: resolves ordinary searches via shared lookupSearchCell() (1/6 at 1 vs 1; 0 draws on auto_found & impossible)", () => {
    const rules = makeRules("star_system", "disabled");
    const enumerator = new EnumeratingChanceSource();
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "hegemony", 1),
      phase: "search",
    };
    const sim = determinize(obs, rules, {}, deriveDecisionRng("search-tbl-seed", 1, 1));

    const area = sim.environs["env_1_a"]!;
    const modified: SimState = { ...sim, operativeIntelligenceById: { scout: 2 },
      environs: { ...sim.environs, [area.id]: { ...area, searchModifier: 5, operatives: [{
        id: "scout", role: "hegemony", lane: "mission_stack", environId: area.id, detected: false,
        disabledThisPhase: false, actedThisTurn: false, wounds: 0, ownedPossessionIds: [],
        possessionCount: 0, transportId: null, guardedById: null,
      }] } } };
    for (const [searchType, strength] of [["operative", 2], ["military", 3]] as const) {
      const result = searchWithoutItems(modified, { type: "search.declare", data: {
        environId: area.id, searchingRole: "hegemony", searchType, hidingValue: 4,
      } }, EnumeratingChanceSource.withFixedChoices([1]));
      assert.equal(result.events.find(e => e.kind === "search.resolved")!.data["searchValue"], strength);
    }
    // Verify searchValue=1 vs hidingValue=1 matches lookupSearchCell(1, 1) -> 1/6 probability
    const cell11 = lookupSearchCell(1, 1);
    assert.equal(cell11.kind, "roll");
    assert.equal(cell11.threshold, 1);
    const branches = enumerator.enumerateBranches((ch) =>
      searchWithoutItems(
        sim,
        { type: "search.declare", data: { environId: "env_1_a", searchType: "operative", searchValue: 1, hidingValue: 1 } },
        ch,
      ),
    );
    assert.equal(branches.length, 6);
    const successProb = branches.reduce(
      (acc, b) => acc + (b.result.events[0]?.data?.["found"] === true ? b.probability : 0),
      0,
    );
    assert.ok(Math.abs(successProb - 1 / 6) < 1e-12, `Expected 1/6 success probability, got ${successProb}`);

    // Verify auto_found (23 vs 1) and impossible (1 vs 5) consume ZERO chance draws
    let calls = 0;
    const spyChance = {
      resolve<T>(node: import("../../engine/rules/forward-model/types.js").ChanceNode<T>): T {
        calls += 1;
        return node.outcomes[0]!.value;
      },
    };
    const autoRes = searchWithoutItems(
      sim,
      { type: "search.declare", data: { environId: "env_1_a", searchType: "operative", searchValue: 23, hidingValue: 1 } },
      spyChance,
    );
    assert.equal(calls, 0, "auto_found must consume 0 chance draws");
    assert.equal(autoRes.events[0]!.data["found"], true);

    const impRes = searchWithoutItems(
      sim,
      { type: "search.declare", data: { environId: "env_1_a", searchType: "operative", searchValue: 1, hidingValue: 5 } },
      spyChance,
    );
    assert.equal(calls, 0, "impossible search must consume 0 chance draws");
    assert.equal(impRes.events[0]!.data["found"], false);
  });

  it("5068566674: computes per-planet galactic taxation yield and loyalty shifts matching authoritative computePlanetTaxation()", () => {
    const baseRules = makeRules("galactic", "relocatable_extension");
    const rules: PublicRules = {
      ...baseRules,
      catalog: {
        ...baseRules.catalog,
        systems: [
          {
            id: "sys_1",
            name: "Sys 1",
            provinceId: "prov_1",
            planets: [
              {
                id: "planet_1",
                name: "P1",
                provinceId: "prov_1",
                taxValue: 5,
                isProvincialCapital: true,
                isCentralGovernmentSeat: true,
                initialLoyalty: 1,
                initialPdbLevel: 1,
                environs: [{ id: "env_1_a", name: "E1", type: "urban", size: 2, hidingCapacity: 2, searchModifier: 0 }],
              },
            ],
          },
        ] as never,
      },
    };

    const makeTaxSim = () =>
      determinize(
        {
          ...makeObservedFixture("galactic", "relocatable_extension", "hegemony", 1),
          turn: 2,
          phase: "resource_administration",
        },
        rules,
        {},
        deriveDecisionRng("tax-parity-seed", 1, 1),
      );
    const chance = new RngChanceSource(deriveDecisionRng("tax-parity-seed", 2, 1));

    for (const rate of ["full", "reduced", "waived"] as const) {
      const expected = computePlanetTaxation(
        {
          planetId: "planet_1",
          taxValue: 5,
          loyalty: 1,
          controlState: "hegemony_controlled",
        },
        rate,
        false,
      );
      const res = step(
        makeTaxSim(),
        { type: "galactic.declareTaxation", data: { provinceId: "prov_1", taxRate: rate } },
        chance,
      );
      assert.equal(
        res.state.economy.resourcesByRole.hegemony,
        expected.collectedTax,
        `Tax yield mismatch for rate=${rate}`,
      );
      assert.equal(
        res.state.planets["planet_1"]!.loyalty,
        expected.loyaltyAfter,
        `Loyalty shift mismatch for rate=${rate}`,
      );
    }
  });

  it("5068612868: enumerates scheduled provinceId and ratesByPlanetId in galactic.declareTaxation passing authoritative validateDeclareTaxation()", () => {
    const baseRules = makeRules("galactic", "relocatable_extension");
    const rules: PublicRules = {
      ...baseRules,
      catalog: {
        ...baseRules.catalog,
        systems: [
          {
            id: "sys_1",
            name: "Sys 1",
            provinceId: "prov_1",
            planets: [
              {
                id: "planet_1",
                name: "P1",
                provinceId: "prov_1",
                taxScheduleSlot: 1,
                taxValue: 5,
                isProvincialCapital: true,
                isCentralGovernmentSeat: true,
                initialLoyalty: 1,
                initialPdbLevel: 1,
                environs: [{ id: "env_1_a", name: "E1", type: "urban", size: 2, hidingCapacity: 2, searchModifier: 0 }],
              },
              {
                id: "planet_2",
                name: "P2",
                provinceId: "prov_1",
                taxScheduleSlot: 1,
                taxValue: 3,
                isProvincialCapital: false,
                isCentralGovernmentSeat: false,
                initialLoyalty: 1,
                initialPdbLevel: 1,
                environs: [{ id: "env_2_a", name: "E2", type: "urban", size: 2, hidingCapacity: 2, searchModifier: 0 }],
              },
            ],
          },
          {
            id: "sys_2",
            name: "Sys 2",
            provinceId: "prov_2",
            planets: [
              {
                id: "planet_3",
                name: "P3",
                provinceId: "prov_2",
                taxScheduleSlot: 2,
                taxValue: 4,
                isProvincialCapital: true,
                isCentralGovernmentSeat: false,
                initialLoyalty: 1,
                initialPdbLevel: 1,
                environs: [{ id: "env_3_a", name: "E3", type: "urban", size: 2, hidingCapacity: 2, searchModifier: 0 }],
              },
            ],
          },
        ] as never,
      },
    };

    const obs: ObservedStateV2 = {
      ...makeObservedFixture("galactic", "relocatable_extension", "hegemony", 3),
      turn: 2,
      phase: "resource_administration",
    };

    // Enumerate both headless and active-prompt taxation actions
    const headlessTax = buildLegalActionSpace(obs, rules)
      .enumerate()
      .filter((a) => a.type === "galactic.declareTaxation");
    const promptTax = buildLegalActionSpace(obs, rules, {
      kind: "galactic.declareTaxation",
      context: {},
    }).enumerate();

    for (const choices of [headlessTax, promptTax]) {
      assert.deepEqual(choices.map(a => (a.data?.["ratesByPlanetId"] as Record<string, string>)["planet_1"]),
        ["full", "reduced", "waived"]);
    }
    assert.equal(headlessTax.length, 3);
    assert.equal(promptTax.length, 3);

    // Construct matching authoritative GalacticState at Turn 2 (scheduled slot 1 -> prov_1)
    const authState = {
      turn: 2,
      stage: "resource_administration",
      resourceAdminSubStage: "taxation",
      provinces: {
        prov_1: {
          id: "prov_1",
          name: "Province 1",
          capitalPlanetId: "planet_1",
          taxScheduleSlot: 1,
          adjacentProvinceIds: ["prov_2"],
          capitalLost: false,
          lastTaxedTurn: null,
        },
        prov_2: {
          id: "prov_2",
          name: "Province 2",
          capitalPlanetId: "planet_3",
          taxScheduleSlot: 2,
          adjacentProvinceIds: ["prov_1"],
          capitalLost: false,
          lastTaxedTurn: null,
        },
      },
      planets: {
        planet_1: {
          id: "planet_1",
          systemId: "sys_1",
          provinceId: "prov_1",
          taxValue: 5,
          loyalty: 1,
          initialLoyalty: 1,
          controlState: "hegemony_controlled",
          actualController: "hegemony",
          politicalState: "active",
          pdbLevel: 1,
          pdbStatus: "up",
          pdbUpkeepCost: 0,
          isProvincialCapital: true,
          isFirstProvinceCapital: true,
          isCentralGovernmentSeat: true,
          isStarFaringHomeworld: false,
          secretEligible: false,
          suppressedUntilTurn: null,
          environIds: ["env_1_a"],
        },
        planet_2: {
          id: "planet_2",
          systemId: "sys_1",
          provinceId: "prov_1",
          taxValue: 3,
          loyalty: 1,
          initialLoyalty: 1,
          controlState: "hegemony_controlled",
          actualController: "hegemony",
          politicalState: "active",
          pdbLevel: 1,
          pdbStatus: "up",
          pdbUpkeepCost: 0,
          isProvincialCapital: false,
          isFirstProvinceCapital: false,
          isCentralGovernmentSeat: false,
          isStarFaringHomeworld: false,
          secretEligible: false,
          suppressedUntilTurn: null,
          environIds: ["env_2_a"],
        },
        planet_3: {
          id: "planet_3",
          systemId: "sys_2",
          provinceId: "prov_2",
          taxValue: 4,
          loyalty: 1,
          initialLoyalty: 1,
          controlState: "hegemony_controlled",
          actualController: "hegemony",
          politicalState: "active",
          pdbLevel: 1,
          pdbStatus: "up",
          pdbUpkeepCost: 0,
          isProvincialCapital: true,
          isFirstProvinceCapital: false,
          isCentralGovernmentSeat: false,
          isStarFaringHomeworld: false,
          secretEligible: false,
          suppressedUntilTurn: null,
          environIds: ["env_3_a"],
        },
      },
    } as unknown as GalacticState;

    for (const action of [...headlessTax, ...promptTax]) {
      const provinceId = action.data?.["provinceId"] as string;
      const ratesByPlanetId = action.data?.["ratesByPlanetId"] as Record<string, "full" | "reduced" | "waived">;
      assert.equal(provinceId, "prov_1");
      assert.equal(ratesByPlanetId["planet_1"], action.data?.["taxRate"]);
      const validation = validateDeclareTaxation(authState, {
        kind: "galactic.declareTaxation",
        provinceId,
        ratesByPlanetId,
      });
      assert.equal(validation.valid, true, `Expected valid taxation action, got: ${validation.valid ? "ok" : validation.reason}`);
    }
  });

  it("5068612870: resolves interplanetary PDB defense fire before arrival (and leaves same-planet movement fire-free)", () => {
    const rules = makeRules("star_system", "disabled");
    const enumerator = new EnumeratingChanceSource();

    const makeInterplanetaryObs = (srcPdbLevel: number, dstPdbLevel: number): ObservedStateV2 => ({
      ...makeObservedFixture("star_system", "disabled", "insurgent", 2),
      phase: "movement",
      activeTurnRole: "insurgent",
      planets: [
        {
          id: "planet_1",
          controlState: "hegemony_controlled",
          actualController: "hegemony",
          loyalty: 1,
          coupMarker: false,
          pdbLevel: srcPdbLevel,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_1_a",
              planetId: "planet_1",
              military: [
                {
                  kind: "revealed_unit",
                  unitId: "u_ins_raider",
                  templateId: "tpl_ins_militia",
                  role: "insurgent",
                  environCombat: 2,
                  mobile: true,
                },
              ],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
            {
              id: "env_1_b",
              planetId: "planet_1",
              military: [],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
        {
          id: "planet_2",
          controlState: "hegemony_controlled",
          actualController: "hegemony",
          loyalty: 1,
          coupMarker: false,
          pdbLevel: dstPdbLevel,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_2_a",
              planetId: "planet_2",
              military: [],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    });

    // 1. Entering enemy-controlled up Level 2 PDB (departure Level 0 -> arrival Level 2 fires on 3-1 column)
    const simArrivalFire = determinize(
      makeInterplanetaryObs(0, 2),
      rules,
      {},
      deriveDecisionRng("pdb-arr-seed", 1, 1),
    );
    const noRoll = EnumeratingChanceSource.withFixedChoices([]);
    const offered = step(simArrivalFire, { type: "ops.move",
      data: { unitId: "u_ins_raider", destinationEnvironId: "env_2_a" } }, noRoll).state;
    assert.equal(offered.units["u_ins_raider"], undefined);
    const declined = step(offered, { type: "base.fire", data: { fire: false } }, noRoll).state;
    assert.equal(declined.units["u_ins_raider"]?.environId, "env_2_a");
    assert.equal(declined.activeDecisionKind, "ops.move");
    const arrivalBranches = enumerator.enumerateBranches((ch) =>
      fireAtMove(rules,
        simArrivalFire,
        { type: "ops.move", data: { unitId: "u_ins_raider", destinationEnvironId: "env_2_a" } },
        ch,
      ),
    );
    assert.equal(arrivalBranches.length, 6, "Arrival Level 2 PDB must trigger a 6-sided defense fire roll");
    // On 3-1 column, defenderLoss is 2, 3, 3, 3, 4, 5 -> ALL 6 rolls >= strength 2 -> eliminated before arrival!
    const eliminatedCount = arrivalBranches.filter(
      (b) => b.result.state.units["u_ins_raider"] === undefined && !b.result.state.environs["env_2_a"]!.unitIds.includes("u_ins_raider"),
    ).length;
    assert.ok(eliminatedCount > 0, "Elimination branches must prevent arrival at destination");

    // 2. Departing enemy-controlled up Level 2 PDB (departure Level 2 fires BEFORE arrival!)
    const simDepartureFire = determinize(
      makeInterplanetaryObs(2, 0),
      rules,
      {},
      deriveDecisionRng("pdb-dep-seed", 1, 1),
    );
    const depBranches = enumerator.enumerateBranches((ch) =>
      fireAtMove(rules,
        simDepartureFire,
        { type: "ops.move", data: { unitId: "u_ins_raider", destinationEnvironId: "env_2_a" } },
        ch,
      ),
    );
    assert.equal(depBranches.length, 6, "Departure Level 2 PDB must trigger a 6-sided defense fire roll");
    assert.ok(
      depBranches.some((b) => b.result.events.some((e) => e.kind === "unit.eliminated_in_transit")),
      "Departure PDB elimination must prevent arrival at destination",
    );

    // 3. Same-planet movement (env_1_a -> env_1_b) must consume ZERO defense fire chance draws!
    let samePlanetCalls = 0;
    const spyChance = {
      resolve<T>(node: import("../../engine/rules/forward-model/types.js").ChanceNode<T>): T {
        samePlanetCalls += 1;
        return node.outcomes[0]!.value;
      },
    };
    const samePlanetRes = step(
      simDepartureFire,
      { type: "ops.move", data: { unitId: "u_ins_raider", destinationEnvironId: "env_1_b" } },
      spyChance,
    );
    assert.equal(samePlanetCalls, 0, "Same-planet movement must incur zero PDB defense fire");
    assert.equal(samePlanetRes.state.units["u_ins_raider"]!.environId, "env_1_b");
  });

  it("5068650965: enumerates valid payloads for mandatory loss.allocate, loss.allocateTransit, and stack.overflow passing IntentKernel.validateIntent()", () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const { host } = createStarSystemSession(campaign, "scn_flashpoint", "mandatory-loss-seed");

    // Place Hegemony forces first so Hegemony units are deployed on the board
    const initView = host.getRoleView("hegemony");
    const initObsV2 = host.getObservedStateV2("hegemony");
    const rules: PublicRules = {
      rulesHash: "mandatory_loss_test",
      ruleset: initView.catalog.ruleset,
      catalog: initView.catalog,
    };
    const initReq = host.getWireDecisionRequest("hegemony");
    if (initReq) {
      const initSpace = buildLegalActionSpace(initObsV2, rules, {
        kind: initReq.kind,
        context: initReq.context,
      });
      const firstAction = initSpace.enumerate()[0];
      assert.ok(firstAction !== undefined);
      const submitRes = host.submitSessionDecision("hegemony", {
        decisionToken: initReq.decisionToken,
        action: {
          kind: firstAction.type as typeof initReq.kind,
          payload: firstAction.data ?? {},
        },
      });
      assert.equal(submitRes.ok, true);
    }

    const roleView = host.getRoleView("hegemony");
    const obsV2 = host.getObservedStateV2("hegemony");

    // Collect two Hegemony revealed units from obsV2
    const hegUnits: { id: string; combat: number }[] = [];
    for (const p of obsV2.planets) {
      for (const e of p.environs) {
        for (const m of e.military) {
          if (m.kind === "revealed_unit" && m.role === "hegemony") {
            hegUnits.push({ id: m.unitId, combat: m.environCombat });
          }
        }
      }
    }
    assert.ok(hegUnits.length >= 2, "Expected at least 2 Hegemony units in minimal-sandbox");
    const eligibleUnitIds = [hegUnits[0]!.id, hegUnits[1]!.id];

    const intentKernel = createIntentKernel();
    const mandatoryCases = [
      {
        kind: "loss.allocate" as const,
        context: {
          context: "military_combat",
          lossCeiling: hegUnits[0]!.combat,
          maxFeasibleRemoval: hegUnits[0]!.combat,
          eligibleUnitIds,
        },
      },
      {
        kind: "loss.allocateTransit" as const,
        context: {
          context: "defense_fire",
          lossCeiling: hegUnits[0]!.combat,
          maxFeasibleRemoval: hegUnits[0]!.combat,
          eligibleUnitIds,
        },
      },
      {
        kind: "stack.overflow" as const,
        context: {
          context: "stack_overflow",
          lossCeiling: 1,
          maxFeasibleRemoval: 1,
          eligibleUnitIds,
        },
      },
    ];

    for (const mc of mandatoryCases) {
      const space = buildLegalActionSpace(obsV2, rules, { kind: mc.kind, context: mc.context });
      const actions = space.enumerate();
      assert.ok(actions.length > 0, `Expected non-empty enumeration for ${mc.kind}`);
      for (const action of actions) {
        assert.equal(action.type, mc.kind);
        const validation = intentKernel.validateIntent(
          roleView.observed,
          { promptId: "p_test", role: "hegemony", kind: mc.kind, context: mc.context },
          { kind: mc.kind, payload: action.data ?? {} },
          roleView.catalog,
        );
        assert.equal(
          validation.valid,
          true,
          `Enumerated ${mc.kind} action rejected by IntentKernel: ${validation.valid ? "ok" : validation.reason}`,
        );
      }
    }
  });

  it("5068650970: resolves search combat using operative combat/endurance profiles (superior defender wounds/eliminates searching operative)", () => {
    const baseRules = makeRules("star_system", "disabled");
    const rules: PublicRules = {
      ...baseRules,
      catalog: {
        ...baseRules.catalog,
        characters: [
          { id: "op_weak_searcher", name: "Weak Searcher", role: "hegemony", combat: 1, endurance: 2, intelligence: 2 },
          { id: "op_superior_def", name: "Superior Defender", role: "insurgent", combat: 9, endurance: 5, intelligence: 2 },
          { id: "op_inferior_def", name: "Inferior Defender", role: "insurgent", combat: 1, endurance: 2, intelligence: 1 },
        ] as never,
      },
    };

    const makeSearchSim = (defenderId: string): SimState =>
      determinize(
        {
          ...makeObservedFixture("star_system", "disabled", "hegemony", 1),
          phase: "search",
          activeTurnRole: "insurgent",
          eliminatedOperativesByRole: { insurgent: 0, hegemony: 0 },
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
                      id: "op_weak_searcher",
                      role: "hegemony",
                      environId: "env_1_a",
                      lane: "mission_stack",
                      wounds: 0,
                      detected: false,
                      actedThisTurn: false,
                      disabledThisPhase: false,
                      ownedPossessionIds: [],
                      possessionCount: 0,
                      transportId: null,
                      guardedById: null,
                    },
                    {
                      id: defenderId,
                      role: "insurgent",
                      environId: "env_1_a",
                      lane: "mission_stack",
                      wounds: 0,
                      detected: true,
                      actedThisTurn: false,
                      disabledThisPhase: false,
                      ownedPossessionIds: null,
                      possessionCount: null,
                      transportId: null,
                      guardedById: null,
                    },
                  ],
                  missionGroups: [],
                  hasInsurgentCamp: false,
                  reactionStatus: "available",
                },
              ],
            },
          ],
        },
        rules,
        {},
        deriveDecisionRng("op-crt-search-seed", 1, 1),
      );

    const one = makeSearchSim("op_inferior_def");
    const env = one.environs["env_1_a"]!;
    const stack = { ...one, environs: { ...one.environs, env_1_a: {
      ...env, operatives: [...env.operatives, { ...env.operatives[1]!, id: "second" }],
    } }, operativeStatsById: {
      op_weak_searcher: { combat: 4, intelligence: 2, endurance: 5 },
      op_inferior_def: { combat: 3, intelligence: 2, endurance: 5 },
      second: { combat: 3, intelligence: 2, endurance: 5 },
    } };
    const combatView: ObservedStateV2 = { ...projectSimStateForSide(stack, "hegemony", rules),
      activeDecisionKind: "opcombat.engage", hasActiveDecision: true,
      operativeCombatContext: { environId: env.id, attackerIds: ["op_weak_searcher"],
        defenderIds: ["op_inferior_def", "second"], allowedModes: ["hand_to_hand"], round: 1 } };
    const engaged = step(determinize(combatView, rules, {}, deriveDecisionRng("engage", 1, 1)),
      buildLegalActionSpace(combatView, rules).enumerate()[0]!, EnumeratingChanceSource.withFixedChoices([]));
    assert.equal(engaged.state.phase, "search");
    assert.equal(engaged.state.activeDecisionKind, "opcombat.posture");
    assert.equal(engaged.state.operativeCombatContext?.["objective"], "kill");
    assert.equal(projectSimStateForSide(engaged.state, "hegemony", rules).operativeCombatContext, null);
    const projected = projectSimStateForSide(engaged.state, "insurgent", rules);
    assert.deepEqual(projected.operativeCombatContext?.["attackerIds"], ["op_weak_searcher"]);
    const posture = buildLegalActionSpace(projected, rules);
    assert.ok(posture.contains({ type: "opcombat.posture",
      data: { activeDefenderIds: ["second"], breakOff: "none" } }));
    const response = step<typeof engaged.state>({ ...engaged.state, activeDecisionKind: "item.respond",
      itemResponseContext: { ...engaged.state.operativeCombatContext, round: 2, triggerKey: "combat:round_gt_1" } },
    { type: "item.respond", data: { pass: true } }, EnumeratingChanceSource.withFixedChoices([]));
    assert.equal(response.state.activeDecisionKind, "opcombat.posture");
    assert.equal(response.state.operativeCombatContext?.["round"], 2);
    assert.equal(response.state.phase, engaged.state.phase);
    const selectedOnly = step(engaged.state, { type: "opcombat.posture",
      data: { activeDefenderIds: ["second"], breakOff: "none" } }, EnumeratingChanceSource.withFixedChoices([5, 5]));
    assert.notEqual(selectedOnly.state.activeDecisionKind, "opcombat.allocateWounds");
    assert.equal(selectedOnly.state.environs[env.id]!.operatives.find(o => o.id === "op_inferior_def")?.wounds, 0);
    const extra = { ...env.operatives[1]!, id: "inactive" };
    const selection = step<typeof engaged.state>({ ...engaged.state,
      environs: { ...engaged.state.environs, [env.id]: { ...env, operatives: [...stack.environs.env_1_a.operatives, extra] } },
      operativeCombatContext: { ...engaged.state.operativeCombatContext, defenderIds: ["op_inferior_def", "second", "inactive"] },
    }, { type: "opcombat.posture", data: { activeDefenderIds: ["op_inferior_def", "second"] } },
    EnumeratingChanceSource.withFixedChoices([5, 5])).state;
    assert.deepEqual(selection.operativeCombatContext?.["targetOperativeIds"], ["op_inferior_def", "second"]);
    const allocated = step(selection, { type: "opcombat.allocateWounds", data: { allocations: {
      op_inferior_def: 1, inactive: 1,
    } } }, EnumeratingChanceSource.withFixedChoices([])).state;
    assert.equal(allocated.environs[env.id]!.operatives.find(o => o.id === "inactive")?.wounds, 0);
    assert.ok((allocated.itemResponseContext?.["defenderIds"] as string[]).includes("inactive"));
    const rolled = step(engaged.state, posture.enumerate()[0]!, EnumeratingChanceSource.withFixedChoices([5, 5]));
    assert.equal(rolled.state.activeDecisionKind, "opcombat.allocateWounds");
    const wounds = buildLegalActionSpace(projectSimStateForSide(rolled.state, "insurgent", rules), rules, { kind: "opcombat.allocateWounds", context: {
      targetOperativeIds: ["injured", "left", "right"], requiredWounds: 2,
    } });
    assert.equal(wounds.enumerate().length, 6);
    assert.ok(wounds.contains({ type: "opcombat.allocateWounds", data: { allocations: { left: 1, right: 1 } } }));
    assert.ok(wounds.contains({ type: "opcombat.allocateWounds", data: { allocations: { injured: 0, left: 1, right: 1 } } }));
    assert.ok(wounds.enumerate().every(a => wounds.contains(a)));
    assert.ok(!wounds.contains({ type: "opcombat.allocateWounds", data: { allocations: { injured: -1, left: 3 } } }));
    // Resume a capture round, then eliminate its sole attacker in the next round.
    const current = rolled.state.environs[env.id]!;
    const interrupted = step<SimState>({ ...engaged.state, environs: { ...engaged.state.environs,
      [env.id]: { ...current, operatives: current.operatives.map(op => op.id === "op_weak_searcher"
        ? { ...op, disabledThisPhase: true } : op) } } }, posture.enumerate()[0]!,
      EnumeratingChanceSource.withFixedChoices([])).state;
    assert.equal(interrupted.activeDecisionKind, "opcombat.resolveDisabled");
    assert.equal(interrupted.activeDecisionOwnerRole, "insurgent");
    assert.deepEqual(interrupted.operativeCombatContext?.["disabledOperativeIds"], ["op_weak_searcher"]);
    const capturedAttacker = step(interrupted, { type: "opcombat.resolveDisabled", data: { choice: "capture" } },
      EnumeratingChanceSource.withFixedChoices([])).state;
    assert.equal(capturedAttacker.environs[env.id]!.operatives.find(op => op.id === "op_weak_searcher")?.lane, "prisoner");
    const fatal = step<SimState>({ ...rolled.state, environs: { ...rolled.state.environs,
      [env.id]: { ...current, operatives: current.operatives.map(op => op.id === "op_inferior_def"
        ? { ...op, transportId: "ship", ownedPossessionIds: ["weapon"] } : { ...op, transportId: null }) } },
      operativeCombatContext: { ...rolled.state.operativeCombatContext, attackerLoss: 0, requiredWounds: 5, captures: 0 } },
      { type: "opcombat.allocateWounds", data: { allocations: { op_inferior_def: 5 } } },
      EnumeratingChanceSource.withFixedChoices([])).state;
    assert.ok(fatal.unavailablePossessionIds?.includes("weapon"));
    assert.equal(fatal.environs[env.id]!.operatives.find(op => op.id === "second")?.transportId, "ship");
    const ordered = step<SimState>({ ...rolled.state, environs: { ...rolled.state.environs,
      [env.id]: { ...current, operatives: [...current.operatives.filter(op => op.role === "insurgent"),
        ...["z", "a"].map(id => ({ ...current.operatives.find(op => op.role === "hegemony")!, id }))] } },
      operativeCombatContext: { ...rolled.state.operativeCombatContext, attackerIds: ["z", "a"],
        attackerLoss: 1, requiredWounds: 0, captures: 0 } },
      { type: "opcombat.allocateWounds", data: { allocations: {} } },
      EnumeratingChanceSource.withFixedChoices([])).state.environs[env.id]!;
    assert.equal(ordered.operatives.find(op => op.id === "a")?.wounds, 1);
    assert.equal(ordered.operatives.find(op => op.id === "z")?.wounds, 0);
    const disabled = step<SimState>({ ...rolled.state, environs: { ...rolled.state.environs,
      [env.id]: { ...current, operatives: current.operatives.map(op => op.id === "second"
        ? { ...op, disabledThisPhase: true, transportId: "ship", ownedPossessionIds: ["shield"], possessionCount: 1 } : op) } },
      operativeCombatContext: { ...rolled.state.operativeCombatContext, attackerLoss: 0, requiredWounds: 5, captures: 0 },
    }, { type: "opcombat.allocateWounds", data: { allocations: { op_inferior_def: 5 } } },
    EnumeratingChanceSource.withFixedChoices([])).state;
    assert.equal(disabled.activeDecisionKind, "opcombat.resolveDisabled");
    assert.equal(disabled.activeDecisionOwnerRole, "hegemony");
    assert.deepEqual(disabled.operativeCombatContext?.["disabledOperativeIds"], ["second"]);
    for (const choice of ["capture", "kill"]) {
      const settled = step(disabled, { type: "opcombat.resolveDisabled", data: { choice } },
        EnumeratingChanceSource.withFixedChoices([])).state;
      assert.equal(settled.hasActiveDecision, false);
      if (choice === "capture") {
        const captive = settled.environs[env.id]!.operatives.find(op => op.id === "second")!;
        assert.deepEqual(captive.ownedPossessionIds, []);
        assert.equal(captive.transportId, null);
        assert.equal(captive.possessionCount, 0);
        assert.equal(captive.guardedById, "op_weak_searcher");
      }
      assert.ok(settled.unavailablePossessionIds?.includes("shield"));
      assert.equal(settled.environs[env.id]!.operatives.find(op => op.id === "second")?.lane,
        choice === "capture" ? "prisoner" : undefined);
    }
    for (const die of [0, 5]) {
      const disengaged = step<SimState>({ ...engaged.state, possessions: createTestCampaign().possessions.possessions,
        environs: { ...engaged.state.environs, [env.id]: { ...current,
          operatives: current.operatives.map(op => op.id === "second"
            ? { ...op, ownedPossessionIds: ["synth_bodyguard"], possessionCount: 1 } : op) } },
      }, { type: "opcombat.posture", data: { breakOff: "all", declaredItemIds: ["synth_bodyguard"] } },
      EnumeratingChanceSource.withFixedChoices([0, die]));
      assert.ok(disengaged.events.some(e => e.kind === "opcombat.disengaged"));
      assert.equal(disengaged.events.filter(e => e.kind === "possession.breakdown_roll").length, 1);
      assert.equal(disengaged.state.environs[env.id]!.operatives.find(o => o.id === "second")?.possessionCount,
        die === 5 ? 0 : 1);
    }
    const window = step<typeof rolled.state>({
      ...rolled.state, environs: { ...rolled.state.environs, [env.id]: { ...current, operatives: [
        ...current.operatives.map(op => op.id === "op_inferior_def"
          ? { ...op, ownedPossessionIds: ["shield"], possessionCount: 1, transportId: "ship" } : op),
        { ...env.operatives[1]!, id: "prior", lane: "prisoner" },
      ] } },
      operativeCombatContext: { ...rolled.state.operativeCombatContext, objective: "capture",
        attackerLoss: 0, captures: 1, requiredWounds: 1 },
    }, { type: "opcombat.allocateWounds", data: { allocations: { op_inferior_def: 1 } } },
    EnumeratingChanceSource.withFixedChoices([0])).state;
    assert.equal(window.activeDecisionKind, "item.respond");
    assert.equal(window.itemResponseContext?.["triggerKey"], "combat:round_gt_1");
    const firstRound = step(window, { type: "item.respond", data: { pass: true } }, EnumeratingChanceSource.withFixedChoices([])).state;
    assert.equal(firstRound.activeDecisionKind, "opcombat.posture");
    const prisoner = firstRound.environs[env.id]!.operatives.find(op => op.id === "op_inferior_def")!;
    assert.equal(prisoner.lane, "prisoner");
    assert.deepEqual(prisoner.ownedPossessionIds, []);
    assert.equal(prisoner.transportId, null);
    assert.equal(firstRound.environs[env.id]!.operatives.find(op => op.id === "second")?.transportId, "ship");
    const resumed = projectSimStateForSide(firstRound, "insurgent", rules);
    assert.deepEqual(resumed.operativeCombatContext?.["combatCaptiveIds"], ["op_inferior_def"]);
    assert.equal(projectSimStateForSide(firstRound, "hegemony", rules).operativeCombatContext, null);
    const lastRound = step({ ...firstRound,
      operativeStatsById: { op_weak_searcher: { combat: 1, intelligence: 1, endurance: 1 },
        second: { combat: 8, intelligence: 1, endurance: 5 } },
    }, { type: "opcombat.posture", data: { breakOff: "none" } },
    EnumeratingChanceSource.withFixedChoices([0, 0])).state;
    const survivors = lastRound.environs[env.id]!.operatives;
    assert.ok(!survivors.some(op => op.id === "op_weak_searcher"));
    assert.equal(survivors.find(op => op.id === "op_inferior_def")?.lane, "mission_stack");
    assert.equal(survivors.find(op => op.id === "op_inferior_def")?.wounds, 1);
    assert.deepEqual(survivors.find(op => op.id === "op_inferior_def")?.ownedPossessionIds, ["shield"]);
    assert.equal(survivors.find(op => op.id === "op_inferior_def")?.transportId, null);
    assert.equal(survivors.find(op => op.id === "prior")?.lane, "prisoner");
    assert.ok(firstRound.unavailablePossessionIds?.includes("shield"));
    assert.ok(!lastRound.unavailablePossessionIds?.includes("shield"));
    assert.deepEqual(lastRound.combatConfiscations, {});
    assert.equal(lastRound.operativeCombatContext, null);

    const loaded = loadCampaignPackFromDir(path.resolve("examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const { catalog } = createStarSystemSession(loaded.value, "scn_flashpoint", "shields").host.getRoleView("insurgent");
    const shielded: typeof engaged.state = { ...engaged.state, possessions: catalog.possessions,
      environs: { ...engaged.state.environs, [env.id]: { ...env, operatives: env.operatives.map(o =>
        ({ ...o, ownedPossessionIds: o.role === "insurgent" ? ["personal_shield", "sniper_weapon"] : [] })) } },
      operativeStatsById: { op_weak_searcher: { combat: 3, intelligence: 2, endurance: 5 },
        op_inferior_def: { combat: 3, intelligence: 2, endurance: 5 } },
      operativeCombatContext: { ...engaged.state.operativeCombatContext, mode: "firefight", defenderIds: ["op_inferior_def"] },
    };
    const declare = { type: "opcombat.posture", data: { breakOff: "none", declaredItemIds: ["personal_shield"] } };
    assert.ok(buildLegalActionSpace(projectSimStateForSide(shielded, "insurgent", rules), { ...rules, catalog }).contains(declare));
    assert.ok(buildLegalActionSpace(projectSimStateForSide(shielded, "insurgent", rules), { ...rules, catalog })
      .contains({ type: "opcombat.posture", data: { breakOff: "none", declaredItemIds: ["sniper_weapon"] } }));
    const firefight = (shield: boolean) => step(shielded, shield ? declare : posture.enumerate()[0]!,
      EnumeratingChanceSource.withFixedChoices([3, 5])).state.environs[env.id]!.operatives[1]!.wounds;
    assert.equal(firefight(false), 2);
    assert.equal(firefight(true), 0);
    for (const combatSide of ["attacker", "defender"] as const) {
      const boosted: SimState = { ...shielded, environs: { ...shielded.environs, [env.id]: {
        ...env, operatives: env.operatives.map(o => o.role !== "insurgent" ? o : { ...o,
          statModifiers: [{ stat: "combat", delta: 12, combatSide, combatModeFilter: "firefight" }] }),
      } } };
      const result = step(boosted, posture.enumerate()[0]!, EnumeratingChanceSource.withFixedChoices([3, 5]));
      assert.equal(result.state.environs[env.id]!.operatives[1]!.wounds, combatSide === "defender" ? 0 : 2);
      assert.equal(projectSimStateForSide(boosted, "hegemony", rules).planets.flatMap(p => p.environs)
        .find(e => e.id === env.id)!.operatives[1]!.statModifiers, undefined);
    }
    for (const delta of [-1, 1]) {
      const modified: SimState = { ...shielded, operativeStatsById: {
        ...shielded.operativeStatsById, op_inferior_def: { combat: 3, intelligence: 2, endurance: 2 } },
        environs: { ...shielded.environs, [env.id]: { ...env, operatives: env.operatives.map(o =>
          o.role === "insurgent" ? { ...o, statModifiers: [{ stat: "endurance", delta }] } : o) } } };
      const result = step(modified, posture.enumerate()[0]!, EnumeratingChanceSource.withFixedChoices([3, 5]));
      assert.equal(result.state.environs[env.id]!.operatives.some(o => o.id === "op_inferior_def"), delta > 0);
    }
    const guarded: typeof shielded = { ...shielded, environs: { ...shielded.environs, [env.id]: {
      ...env, operatives: env.operatives.map(o => ({ ...o, ownedPossessionIds: o.role === "insurgent" ? ["bodyguard_bot"] : [] })),
    } } };
    const sacrifice = buildLegalActionSpace(projectSimStateForSide(guarded, "insurgent", rules), { ...rules, catalog })
      .enumerate().find(a => a.data?.["declaredItemModes"] && a.data["breakOff"] === "none");
    assert.deepEqual(sacrifice?.data?.["declaredItemModes"], { bodyguard_bot: "mode_bodyguard_absorb" });
    const saved = step(guarded, sacrifice!, EnumeratingChanceSource.withFixedChoices([3, 5])).state.environs[env.id]!.operatives[1]!;
    assert.equal(saved.wounds, 1);
    assert.deepEqual(saved.ownedPossessionIds, []);
    const mental: typeof engaged.state = {
      ...engaged.state,
      creatures: [{ id: "wisp", combat: 5, endurance: 8, attackStat: "intelligence" }] as never,
      operativeStatsById: { op_inferior_def: { combat: 1, intelligence: 4, endurance: 4 } },
      environs: { ...engaged.state.environs, [env.id]: { ...env,
        operatives: env.operatives.map(op => ({ ...op, wounds: 2 })) } },
      operativeCombatContext: { source: "creature", creatureId: "wisp", environId: env.id,
        mode: "firefight", defenderIds: ["op_inferior_def"] },
    };
    const psychic = step(mental, posture.enumerate()[0]!, EnumeratingChanceSource.withFixedChoices([1, 1]));
    assert.equal(psychic.state.environs[env.id]!.operatives.find(op => op.id === "op_inferior_def")?.wounds, 2);
    for (const source of ["creature", "security_drones", "hostile_residents"]) {
      const encounter: typeof engaged.state = { ...engaged.state,
        creatures: [{ id: "beast", combat: 1, endurance: 20, maxRounds: 2 }] as never,
        speciesProfiles: [{ id: "resident", combat: 1, endurance: 20 }] as never,
        operativeCombatContext: { ...engaged.state.operativeCombatContext, source,
          creatureId: "beast", speciesId: "resident", creatureWounds: 1 },
      };
      if (source === "hostile_residents") {
        const blade: ReturnType<typeof step<SimState>> = step<SimState>({ ...encounter, possessions: loaded.value.possessions.possessions,
          environs: { ...encounter.environs, [env.id]: { ...current, operatives: current.operatives.map(op =>
            op.id === "second" ? { ...op, ownedPossessionIds: ["stealth_blade"], possessionCount: 1 } : op) } } },
          { type: "opcombat.posture", data: { declaredItemIds: ["stealth_blade"], breakOff: "none" } },
          EnumeratingChanceSource.withFixedChoices([0, 0]));
        assert.deepEqual(blade.state.environs[env.id]!.operatives.find(o => o.id === "second")?.ownedPossessionIds, []);
        assert.ok(!blade.state.unavailablePossessionIds?.includes("stealth_blade"));
        const later = step(blade.state, posture.enumerate()[0]!, EnumeratingChanceSource.withFixedChoices([0, 0]));
        assert.deepEqual(later.state.operativeCombatContext?.["declaredDefenderItemIds"] ?? [], []);
        for (const die of [0, 5]) {
          const used: ReturnType<typeof step<SimState>> = step<SimState>({ ...encounter, possessions: loaded.value.possessions.possessions,
            environs: { ...encounter.environs, [env.id]: { ...current, operatives: current.operatives.map(op =>
              op.id === "second" ? { ...op, ownedPossessionIds: ["ecm_scrambler"], possessionCount: 1 } : op) } } },
            { type: "opcombat.posture", data: { declaredItemIds: ["ecm_scrambler"], breakOff: "none" } },
            EnumeratingChanceSource.withFixedChoices([die, 0, 0]));
          assert.equal(used.events[0]?.kind, "possession.breakdown_roll");
          assert.equal(used.events[0]?.data["cadence"], "per_use");
          assert.equal(used.events[0]?.data["brokeDown"], die === 5);
          assert.equal(used.state.environs[env.id]!.operatives.find(o => o.id === "second")?.possessionCount,
            die === 5 ? 0 : 1);
          const passed = step(used.state, { type: "item.respond", data: { pass: true } }, EnumeratingChanceSource.withFixedChoices([]));
          const again = step(passed.state, posture.enumerate()[0]!, EnumeratingChanceSource.withFixedChoices([0, 0]));
          assert.ok(!again.events.some(e => e.kind === "possession.breakdown_roll"));
        }
      }
      const next = step(encounter, posture.enumerate()[0]!, EnumeratingChanceSource.withFixedChoices([0, 0]));
      assert.equal(next.state.activeDecisionKind, "item.respond", source);
      assert.equal(next.state.itemResponseContext?.["source"], source);
      assert.ok(Number(next.state.itemResponseContext?.["creatureWounds"]) > 1);
      assert.equal(next.state.environs[env.id]!.operatives[0]!.wounds, 0);
      const exhausted = step({ ...encounter, operativeCombatContext: {
        ...encounter.operativeCombatContext, creatureWounds: 19,
      } }, posture.enumerate()[0]!, EnumeratingChanceSource.withFixedChoices([0, 0]));
      assert.equal(exhausted.state.activeDecisionKind, null);
    }
    const allocation = buildLegalActionSpace(projectSimStateForSide(rolled.state, "insurgent", rules), rules);
    const wounded = step(rolled.state, allocation.enumerate()[0]!, EnumeratingChanceSource.withFixedChoices([]));
    assert.equal(wounded.state.phase, "search");
    assert.ok(wounded.state.environs[env.id]!.operatives.some(o => o.wounds > 0));

    const search = { type: "search.declare", data: {
      environId: "env_1_a", searchType: "operative", searchValue: 23, hidingValue: 1,
    } };
    const paired = searchWithoutItems(stack, search, EnumeratingChanceSource.withFixedChoices([]));
    assert.deepEqual(paired.state.operativeCombatContext?.["defenderIds"], ["op_inferior_def", "second"]);
    assert.equal(paired.state.environs["env_1_a"]!.operatives[0]!.wounds, 0);
    const declined = step(paired.state, { type: "opcombat.engage", data: { pass: true } },
      EnumeratingChanceSource.withFixedChoices([]));
    assert.equal(declined.state.hasActiveDecision, false);
    assert.equal(declined.state.phase, "search");
    assert.deepEqual(declined.state.environs["env_1_a"]!.operatives.map(o => o.wounds), [0, 0, 0]);
    for (const [id, die, eliminated] of [
      ["op_superior_def", 0, "op_weak_searcher"], ["op_inferior_def", 5, "op_inferior_def"],
    ] as const) {
      const hit = searchWithoutItems(makeSearchSim(id), search, EnumeratingChanceSource.withFixedChoices([]));
      const attack = step(hit.state, { type: "opcombat.engage", data: { mode: "hand_to_hand", objective: "kill" } },
        EnumeratingChanceSource.withFixedChoices([]));
      assert.equal(attack.state.activeDecisionKind, "opcombat.posture");
      const round = step(attack.state, { type: "opcombat.posture", data: { breakOff: "none" } },
        EnumeratingChanceSource.withFixedChoices([die]));
      assert.equal(round.state.environs["env_1_a"]!.operatives.some(o => o.id === eliminated), false);
    }
  });

  it("5068650978: applies Galactic territorial VP (3 VP < 26 threshold => Hegemony deadline victory) on Turn 20 PT4 matching evaluateGalacticVictory()", () => {
    const rules = makeRules("galactic", "relocatable_extension");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("galactic", "relocatable_extension", "hegemony", 3),
      turn: 20,
      turnLimit: 20,
      turnSlot: 4,
      playerTurnOrdinal: 80,
      phase: "end_of_turn_checkpoint",
      activeTurnRole: "hegemony",
      planets: makeObservedFixture("galactic", "relocatable_extension", "hegemony", 3).planets.map((p) => ({
        ...p,
        controlState: "insurgent_controlled",
        actualController: "insurgent",
      })),
    };

    const loaded = loadCampaignPackFromDir(path.resolve("examples/galactic-stress-sandbox"));
    assert.ok(loaded.ok);
    const ast = loaded.value.scenarios.find(s => s.id === "scn_stress_galactic_fixed")!.victoryConditionAst!;
    const scheduled = determinize({ ...obs, planets: Array.from({ length: 25 }, (_, i) => ({
      ...obs.planets[0]!, id: i === 0 ? "pln_01" : "ordinary_" + i, environs: [],
    })) }, { ...rules, catalog: { ...rules.catalog, victoryConditionAst: ast } }, {},
    deriveDecisionRng("deadline", 1, 1));
    assert.equal(evaluateForwardModelVictory(scheduled, "instant_victory").finalVp.insurgent, 25);
    const deadline = evaluateForwardModelVictory({ ...scheduled, hq: { ...scheduled.hq, hqRevealed: true },
      eliminatedOperativesByRole: { insurgent: 2, hegemony: 0 } });
    assert.equal(deadline.finalVp.hegemony, 5);
    const graduated = evaluateForwardModelVictory({ ...scheduled, planetOrder: scheduled.planetOrder.slice(0, 18),
      variantFlags: { ...scheduled.variantFlags, graduatedEndgameWithoutInstantVictory: true } });
    assert.equal(graduated.winner, null);
    assert.equal(graduated.reason, "graduated_endgame_ladder");
    const missed = evaluateForwardModelVictory({ ...scheduled, victoryConditionAst: { ...ast,
      endOfGameScoring: { ...ast.endOfGameScoring!, tieBreaker: "insurgent",
        deadlineScoreThreshold: { role: "insurgent", minScore: 28 } } } });
    assert.equal(missed.winner, "hegemony");
    assert.equal(evaluateForwardModelVictory({ ...scheduled, turn: 19 }).finalVp.insurgent, 25);
    assert.equal(deadline.finalVp.insurgent, 27);
    assert.equal(deadline.winner, "insurgent");
    const homeworld = determinize(obs, { ...rules, catalog: { ...rules.catalog,
      populationHomeworldIds: ["planet_2"] } }, {}, deriveDecisionRng("homeworld", 1, 1));
    assert.equal(homeworld.planets["planet_2"]!.isStarFaringHomeworld, true);
    assert.equal(evaluateForwardModelVictory(homeworld).finalVp.insurgent, 5);
    const sim = determinize(obs, rules, {}, deriveDecisionRng("gal-deadline-vp-seed", 1, 1));
    const res = step(
      sim,
      { type: "advance_phase" },
      new RngChanceSource(deriveDecisionRng("gal-deadline-vp-seed", 2, 1)),
    );

    const contested = step({
      ...sim, tableOverrides: { planetControl: { "insurgent_controlled:up:zero": "neither",
        "insurgent_controlled:down:zero": "neither" } },
      planets: Object.fromEntries(Object.entries(sim.planets).map(([id, planet]) =>
        [id, { ...planet, actualController: "neither", isCentralGovernmentSeat: true }])),
    }, { type: "advance_phase" }, new RngChanceSource(deriveDecisionRng("gal-deadline-vp-seed", 2, 1)));
    assert.equal(contested.outcome?.finalVp.insurgent, 0);

    // Build matching authoritative GalacticState for evaluateGalacticVictory() parity check
    const authGalactic = {
      turn: 20,
      turnLimit: 20,
      turnSlot: 4,
      playerTurnOrdinal: 80,
      stage: "end_of_turn_checkpoint",
      territorialVpThreshold: 26,
      ruleset: {
        variantFlags: {
          disableExposedHqInstantDefeat: false,
          graduatedEndgameWithoutInstantVictory: false,
        },
      },
      hq: { mode: "relocatable_extension", revealed: false, destroyed: false },
      operatives: {
        op_ins_1: { id: "op_ins_1", role: "insurgent", lane: "mission_stack" },
      },
      planets: {
        planet_1: { id: "planet_1", actualController: "insurgent", politicalState: "active", isCentralGovernmentSeat: false, isFirstProvinceCapital: false, isProvincialCapital: false, isStarFaringHomeworld: false },
        planet_2: { id: "planet_2", actualController: "insurgent", politicalState: "active", isCentralGovernmentSeat: false, isFirstProvinceCapital: false, isProvincialCapital: false, isStarFaringHomeworld: false },
        planet_3: { id: "planet_3", actualController: "insurgent", politicalState: "active", isCentralGovernmentSeat: false, isFirstProvinceCapital: false, isProvincialCapital: false, isStarFaringHomeworld: false },
      },
    } as unknown as GalacticState;

    const authOutcome = evaluateGalacticVictory(authGalactic, "end_of_game_turn");
    assert.ok(authOutcome !== null);
    assert.equal(authOutcome.winner, "hegemony");
    assert.equal(authOutcome.insurgentTerritorialVp, 3);

    assert.equal(res.terminal, true);
    assert.ok(res.outcome !== null);
    assert.equal(res.outcome.winner, authOutcome.winner);
    assert.equal(res.outcome.finalVp.insurgent, 3);
  });

  it("5068694012 & 5068694017 + full audit: enumerates authoritative payloads for opcombat.resolveDisabled, opcombat.engage, opcombat.posture, search.*, and all Star System prompt kinds", () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const { host } = createStarSystemSession(campaign, "scn_flashpoint", "prompt-audit-seed");

    // Place Hegemony forces so units & operatives are deployed on the board
    const initView = host.getRoleView("hegemony");
    const initObsV2 = host.getObservedStateV2("hegemony");
    const rules: PublicRules = {
      rulesHash: "prompt_audit_test",
      ruleset: initView.catalog.ruleset,
      catalog: initView.catalog,
    };
    const initReq = host.getWireDecisionRequest("hegemony");
    if (initReq) {
      const firstAction = buildLegalActionSpace(initObsV2, rules, {
        kind: initReq.kind,
        context: initReq.context,
      }).enumerate()[0];
      assert.ok(firstAction !== undefined);
      assert.equal(
        host.submitSessionDecision("hegemony", {
          decisionToken: initReq.decisionToken,
          action: { kind: firstAction.type as typeof initReq.kind, payload: firstAction.data ?? {} },
        }).ok,
        true,
      );
    }

    const roleView = host.getRoleView("hegemony");
    const obsV2 = host.getObservedStateV2("hegemony");
    const intentKernel = createIntentKernel();
    const envWithHegOp = obsV2.planets
      .flatMap((p) => p.environs)
      .find((e) => e.operatives.some((o) => o.role === "hegemony"));
    const firstEnv = envWithHegOp ?? obsV2.planets[0]!.environs[0]!;
    const hegOpId = firstEnv.operatives.find((o) => o.role === "hegemony")?.id ?? "op_1";

    // 1. 5068694012: opcombat.resolveDisabled MUST emit { choice: "capture" | "kill" } (NEVER outcome)
    const resolveDisabledActions = buildLegalActionSpace(obsV2, rules, {
      kind: "opcombat.resolveDisabled",
      context: {},
    }).enumerate();
    assert.deepEqual(
      resolveDisabledActions.map((a) => a.data),
      [{ choice: "capture" }, { choice: "kill" }],
    );

    // 2. 5068694017: opcombat.engage with passAllowed: true includes { pass: true } and NEVER { engage: false }
    const engageOptional = buildLegalActionSpace(obsV2, rules, {
      kind: "opcombat.engage",
      context: { passAllowed: true, allowedModes: ["firefight"], environId: firstEnv.id },
    }).enumerate();
    assert.equal(engageOptional.some((a) => a.data?.["pass"] === true), true);
    assert.equal(engageOptional.some((a) => "engage" in (a.data ?? {})), false);

    // 3. 5068694017: opcombat.engage with passAllowed: false OMITS { pass: true }
    const engageMandatory = buildLegalActionSpace(obsV2, rules, {
      kind: "opcombat.engage",
      context: { passAllowed: false, allowedModes: ["hand_to_hand"], environId: firstEnv.id },
    }).enumerate();
    assert.equal(engageMandatory.some((a) => a.data?.["pass"] === true), false);
    assert.equal(engageMandatory.length, 2);

    // 4. Full prompt-kind matrix validated against IntentKernel AND ws3bDomainModule.intentValidators
    const auditedPrompts: readonly {
      readonly kind: import("../../engine/core/client.js").DecisionKind;
      readonly context: Readonly<Record<string, unknown>>;
    }[] = [
      { kind: "opcombat.resolveDisabled", context: {} },
      { kind: "opcombat.engage", context: { passAllowed: true, allowedModes: ["firefight", "hand_to_hand"], environId: firstEnv.id } },
      { kind: "opcombat.engage", context: { passAllowed: false, allowedModes: ["firefight"], environId: firstEnv.id } },
      { kind: "opcombat.posture", context: { breakOffPolicy: "normal", round: 1, environId: firstEnv.id } },
      { kind: "opcombat.posture", context: { breakOffPolicy: "never", round: 1, environId: firstEnv.id } },
      { kind: "opcombat.posture", context: { breakOffPolicy: "not_first_round", round: 1, environId: firstEnv.id } },
      { kind: "opcombat.allocateWounds", context: { targetOperativeIds: [hegOpId], requiredWounds: 2 } },
      { kind: "search.declare", context: { environId: firstEnv.id, remainingSearchTypes: ["operative", "military"] } },
      { kind: "search.respond", context: { environId: firstEnv.id } },
      { kind: "base.detect", context: {} },
      { kind: "base.fire", context: {} },
      { kind: "combat.declare", context: { environId: firstEnv.id } },
      { kind: "combat.order", context: { eligibleEnvironIds: [firstEnv.id] } },
      { kind: "combat.nameLeader", context: { environId: firstEnv.id } },
      { kind: "missions.drawOrStop", context: { canStopEarly: true } },
      { kind: "missions.drawOrStop", context: { canStopEarly: false } },
      { kind: "missions.bankOrContinue", context: {} },
      { kind: "missions.rearrange", context: {} },
      { kind: "missions.assign", context: {} },
      { kind: "missions.chooseEnviron", context: { eligibleEnvironIds: [firstEnv.id] } },
      { kind: "missions.bonusOrder", context: { groupIds: ["grp_1", "grp_2", "grp_3"] } },
      { kind: "missions.chooseTarget", context: { eligibleTargetIds: ["tgt_1"] } },
      { kind: "event.chooseForce", context: {} },
      { kind: "event.chooseOption", context: { options: ["opt_a", "opt_b"] } },
      { kind: "rebellion.attack", context: { environId: firstEnv.id } },
      { kind: "rebellion.attack", context: { eligibleCombatEnvironIds: [firstEnv.id] } },
      { kind: "rebellion.purchase", context: { environId: firstEnv.id, availableFp: 2 } },
      { kind: "turn.replaceTransport", context: { eligibleOperativeIds: [hegOpId] } },
      { kind: "custody.assignGuard", context: { prisonerId: "op_pris", eligibleGuardIds: [hegOpId] } },
      { kind: "custody.reassignTransport", context: { transportId: "tr_1", eligibleOwnerIds: [hegOpId] } },
      { kind: "reward.assign", context: { eligibleOperativeIds: [hegOpId] } },
      { kind: "ops.prisoners", context: {} },
      { kind: "ops.reorganize", context: { eligibleEnvironIds: [firstEnv.id] } },
      { kind: "turn.heal", context: {} },
      { kind: "item.respond", context: { triggerKey: "generic" } },
      { kind: "camp.sweep", context: { eligibleEnvironIds: [] } },
    ];

    for (const p of auditedPrompts) {
      const actions = buildLegalActionSpace(obsV2, rules, p).enumerate();
      assert.ok(actions.length > 0, `Expected non-empty actions for ${p.kind}`);
      const prompt = { promptId: "p_audit", role: "hegemony" as const, kind: p.kind, context: p.context };
      const ws3bValidator = ws3bDomainModule.intentValidators?.[p.kind];
      for (const action of actions) {
        assert.equal(action.type, p.kind);
        const gameAction = { kind: p.kind, payload: action.data ?? {} };
        const kv = intentKernel.validateIntent(roleView.observed, prompt, gameAction, roleView.catalog);
        assert.equal(
          kv.valid,
          true,
          `IntentKernel rejected enumerated ${p.kind} payload ${JSON.stringify(action.data)}: ${kv.valid ? "ok" : kv.reason}`,
        );
        if (ws3bValidator !== undefined) {
          const mv = ws3bValidator(roleView.observed, prompt, gameAction, roleView.catalog);
          assert.equal(
            mv.valid,
            true,
            `ws3bDomainModule rejected enumerated ${p.kind} payload ${JSON.stringify(action.data)}: ${mv.valid ? "ok" : mv.reason}`,
          );
        }
      }
    }
  });

  it("5068733131: passing ops.move clears movement usage and offers enemy reactions", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
      phase: "movement",
      activeTurnRole: "insurgent",
      hasActiveDecision: true,
      movedUnitIds: ["u_prev"],
    };
    const sim = determinize(obs, rules, {}, deriveDecisionRng("pass-move-seed", 1, 1));
    const res = step(
      sim,
      { type: "ops.move", data: { pass: true } },
      new RngChanceSource(deriveDecisionRng("pass-move-seed", 2, 1)),
    );
    assert.notEqual(res.state.phase, "movement");
    assert.equal(res.state.phase, "reaction");
    assert.equal(res.state.activeDecisionKind, "reaction.move");
    assert.deepEqual(res.state.movedUnitIds, []);
  });

  it("5068733133: moves the entire selected military escort cohort together and shares interplanetary defense fire", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 2),
      phase: "movement",
      activeTurnRole: "insurgent",
      planets: [
        {
          id: "planet_1",
          controlState: "insurgent_controlled",
          actualController: "insurgent",
          loyalty: -2,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_1_a",
              planetId: "planet_1",
              military: [
                {
                  kind: "revealed_unit",
                  unitId: "u_esc_1",
                  templateId: "tpl_ins_militia",
                  role: "insurgent",
                  environCombat: 1,
                  mobile: true,
                },
                {
                  kind: "revealed_unit",
                  unitId: "u_esc_2",
                  templateId: "tpl_ins_militia",
                  role: "insurgent",
                  environCombat: 1,
                  mobile: true,
                },
              ],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
            {
              id: "env_1_b",
              planetId: "planet_1",
              military: [],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
        {
          id: "planet_2",
          controlState: "hegemony_controlled",
          actualController: "hegemony",
          loyalty: 2,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_2_a",
              planetId: "planet_2",
              military: [],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    // 1. Same-planet move of both escort units together
    const simSame = determinize(obs, rules, {}, deriveDecisionRng("escort-same-seed", 1, 1));
    const sameRes = step(
      simSame,
      {
        type: "ops.move",
        data: {
          originEnvironId: "env_1_a",
          destinationEnvironId: "env_1_b",
          escortUnitIds: ["u_esc_1", "u_esc_2"],
          cohortIds: ["u_esc_1", "u_esc_2"],
          mode: "military_escort",
        },
      },
      new RngChanceSource(deriveDecisionRng("escort-same-seed", 2, 1)),
    );
    assert.equal(sameRes.state.units["u_esc_1"]!.environId, "env_1_b");
    assert.equal(sameRes.state.units["u_esc_2"]!.environId, "env_1_b");
    assert.deepEqual(sameRes.state.environs["env_1_a"]!.unitIds, []);
    assert.deepEqual(sameRes.state.environs["env_1_b"]!.unitIds, ["u_esc_1", "u_esc_2"]);
    assert.equal(sameRes.state.movedUnitIds?.includes("u_esc_1"), true);
    assert.equal(sameRes.state.movedUnitIds?.includes("u_esc_2"), true);

    // 2. Interplanetary move to Hegemony PDB Level 1 (up): single defense-fire roll (die 2 on 1-1 => 1 loss)
    // eliminates u_esc_1 while u_esc_2 survives and arrives at env_2_a!
    let defenseRolls = 0;
    const oneLossChance = {
      resolve<T>(node: import("../../engine/rules/forward-model/types.js").ChanceNode<T>): T {
        defenseRolls += 1;
        // Level 1 PDB (col 1-1) die 2 (index 1) deals 1 movingUnitLoss ("3/1")
        return node.outcomes[1]!.value;
      },
    };
    const joint = buildLegalActionSpace(obs, rules, { kind: "ops.move", context: {} }).enumerate()
      .find(a => a.data?.["destinationEnvironId"] === "env_2_a" && Array.isArray(a.data["escortUnitIds"]) &&
        a.data["escortUnitIds"].length === 2);
    assert.ok(joint);
    assert.ok(buildLegalActionSpace(obs, rules).contains(joint));
    assert.ok(!buildLegalActionSpace({ ...obs, movedUnitIds: ["u_esc_1"] }, rules).contains(joint));
    const large = buildLegalActionSpace({ ...obs, planets: obs.planets.map(p => ({ ...p,
      environs: p.environs.map(e => e.id !== "env_1_a" ? e : { ...e,
        military: Array.from({ length: 40 }, (_, i) => ({ ...e.military[0]!, unitId: "escort_" + i })) }),
    })) }, rules, { kind: "ops.move", context: {} });
    assert.equal(large.enumerate(3).length, 3);
    assert.ok(large.contains(large.sample(deriveDecisionRng("large-cohort", 1, 1))));
    const interRes = fireAtMove(rules,
      simSame,
      joint, oneLossChance,
    );
    assert.equal(defenseRolls, 1, "Combined escort cohort must share ONE arrival PDB defense-fire roll");
    const arrivedCount = interRes.state.environs["env_2_a"]!.unitIds.length;
    assert.equal(arrivedCount, 1, "1 unit eliminated by 1-loss PDB hit, 1 unit survives and arrives");
    assert.equal(interRes.state.environs["env_1_a"]!.unitIds.length, 0);
    assert.equal(interRes.state.movedUnitIds?.includes("u_esc_1"), true);
    assert.equal(interRes.state.movedUnitIds?.includes("u_esc_2"), true);
  });

  it("5068733136: resolves missions.drawOrStop (draw advances deck/progress in missions vs stop advances to turn_end_heal) and loss.allocate", () => {
    const rules = makeRules("star_system", "disabled");
    const baseObs = makeObservedFixture("star_system", "disabled", "insurgent", 1);
    const obs: ObservedStateV2 = {
      ...baseObs,
      phase: "missions",
      missionDraw: { environId: "env_1_a", drawCount: 0, drawLimit: 3 },
      activeTurnRole: "insurgent",
      deckSummary: {
        drawPileCount: 3,
        discardPileCount: 0,
        resolvingCount: 0,
        reservedBonusCount: 0,
      },
      planets: [
        {
          ...baseObs.planets[0]!,
          environs: [
            {
              ...baseObs.planets[0]!.environs[0]!,
              military: [
                {
                  kind: "revealed_unit",
                  unitId: "u_loss_1",
                  templateId: "tpl_ins_militia",
                  role: "insurgent",
                  environCombat: 1,
                  mobile: true,
                },
              ],
              missionGroups: [
                {
                  id: "grp_1",
                  role: "insurgent",
                  environId: baseObs.planets[0]!.environs[0]!.id,
                  missionCode: "D",
                  memberIds: ["op_ins_1"],
                  isCamp: false,
                  accumulatedLetters: 1,
                  aborted: false,
                },
              ],
            },
          ],
        },
      ],
    };

    const sim = determinize(
      obs,
      rules,
      { actionDeckOrder: ["card_a", "card_b", "card_c"] },
      deriveDecisionRng("missions-draw-seed", 1, 1),
    );

    // 1. decision: "draw" draws top card, increments accumulatedLetters, and STAYS in missions!
    const recycled = step<SimState>({ ...sim, deck: {
      drawPile: [], outsideDrawPile: ["held", "reserved", "match"], resolvingCount: 1,
      reservedBonusCount: 1, discardPileCount: 1,
    } }, { type: "missions.drawOrStop", data: { decision: "draw" } }, EnumeratingChanceSource.withFixedChoices([]));
    assert.equal(recycled.events.find(e => e.kind === "missions.drawn")?.data["cardId"], "match");
    assert.equal(recycled.state.missionDraw?.drawCount, 1);
    assert.deepEqual(recycled.state.deck?.outsideDrawPile, ["held", "reserved", "match"]);
    const drawRes = step(
      sim,
      { type: "missions.drawOrStop", data: { decision: "draw" } },
      new RngChanceSource(deriveDecisionRng("missions-draw-seed", 2, 1)),
    );
    assert.equal(drawRes.state.phase, "missions");
    assert.equal(drawRes.state.deck?.drawPile.length, 2);
    assert.equal(drawRes.state.deck?.discardPileCount, 1);
    const envId = baseObs.planets[0]!.environs[0]!.id;
    assert.equal(drawRes.state.environs[envId]!.missionGroups[0]!.accumulatedLetters, 2);
    assert.equal(drawRes.events.some((e) => e.kind === "missions.drawn"), true);

    const first = drawRes.state.environs[envId]!;
    const other = { ...first, id: "other", missionGroups: [
      { ...first.missionGroups[0]!, id: "other_group", environId: "other" },
    ] };
    const planet = sim.planets[first.planetId]!;
    const ordering: typeof sim = {
      ...sim, missionDraw: null, hasActiveDecision: true, activeDecisionKind: "missions.chooseEnviron",
      activeDecisionOwnerRole: "insurgent",
      planets: { ...sim.planets, [planet.id]: { ...planet, environIds: [first.id, other.id] } },
      environs: { ...sim.environs, other: { ...other, size: 2, unitIds: [] } },
    };
    const options = buildLegalActionSpace(projectSimStateForSide(ordering, "insurgent", rules), rules).enumerate();
    assert.deepEqual(options.map(a => a.data?.["environId"]), [first.id, other.id]);
    const selected = step(ordering, options[1]!, EnumeratingChanceSource.withFixedChoices([])).state;
    assert.equal(selected.phase, ordering.phase);
    assert.deepEqual(selected.missionDraw, { environId: other.id, drawCount: 0, drawLimit: 2 });
    const draws = buildLegalActionSpace(projectSimStateForSide(selected, "insurgent", rules), rules).enumerate();
    assert.deepEqual(draws, [{ type: "missions.drawOrStop", data: { environId: other.id, decision: "draw" } }]);
    assert.deepEqual(selected.environs[first.id], sim.environs[first.id]);
    const stopOther = buildLegalActionSpace(obs, rules, {
      kind: "missions.drawOrStop", context: { environId: "other", canStopEarly: true },
    }).enumerate().find(a => a.data?.["decision"] === "stop")!;
    const partial = step<typeof drawRes.state>(
      { ...drawRes.state, environs: { ...drawRes.state.environs, other } },
      stopOther, new RngChanceSource(deriveDecisionRng("missions-draw-seed", 3, 1)),
    );
    assert.equal(partial.state.phase, "missions");
    assert.equal(partial.state.environs["other"]!.missionGroups.length, 0);
    assert.deepEqual(partial.state.environs[envId], first);
    assert.deepEqual(partial.state.deck?.drawPile.slice().sort(), ["card_a", "card_b", "card_c"]);
    assert.equal(partial.state.deck?.discardPileCount, 0);
    const branches = new EnumeratingChanceSource().enumerateBranches(chance =>
      step(partial.state, { type: "missions.drawOrStop", data: { decision: "draw" } }, chance));
    assert.equal(branches.length, 3);

    // 2. decision: "stop" clears mission groups, reshuffles deck, and advances to turn_end_heal!
    const stopRes = step(
      drawRes.state,
      { type: "missions.drawOrStop", data: { decision: "stop" } },
      new RngChanceSource(deriveDecisionRng("missions-draw-seed", 3, 1)),
    );
    assert.equal(stopRes.state.phase, "turn_end_heal");
    assert.equal(stopRes.state.environs[envId]!.missionGroups.length, 0);
    assert.equal(stopRes.state.deck?.discardPileCount, 0);
    assert.equal(stopRes.state.deck?.drawPile.length, 3);
    assert.equal(stopRes.events.some((e) => e.kind === "missions.stopped"), true);

    // 3. Proactive loss.allocate removes selected unitIds without advancing the phase!
    const lossRes = step(
      sim,
      { type: "loss.allocate", data: { unitIds: ["u_loss_1"] } },
      new RngChanceSource(deriveDecisionRng("missions-draw-seed", 4, 1)),
    );
    assert.equal(lossRes.state.phase, "missions");
    assert.equal(lossRes.state.units["u_loss_1"], undefined);
    assert.equal(lossRes.state.environs[envId]!.unitIds.includes("u_loss_1"), false);
  });

  it("5068790363: evaluates Galactic territorial victory (>= 26 VP) at Turn 3 PT2 mid_turn_checkpoint", () => {
    const rules = makeRules("galactic", "relocatable_extension");
    const baseObs = makeObservedFixture("galactic", "relocatable_extension", "hegemony", 26);
    const obs: ObservedStateV2 = {
      ...baseObs,
      turn: 3,
      turnLimit: 20,
      turnSlot: 2,
      playerTurnOrdinal: 10,
      phase: "mid_turn_checkpoint",
      activeTurnRole: "hegemony",
      planets: baseObs.planets.map((p) => ({
        ...p,
        controlState: "insurgent_controlled",
        actualController: "insurgent",
      })),
    };
    const sim = determinize(obs, rules, {}, deriveDecisionRng("gal-pt2-vp-seed", 1, 1));
    const res = step(
      sim,
      { type: "advance_phase" },
      new RngChanceSource(deriveDecisionRng("gal-pt2-vp-seed", 2, 1)),
    );
    assert.equal(res.terminal, true);
    assert.ok(res.outcome !== null);
    assert.equal(res.outcome.winner, "insurgent");
    assert.equal(res.outcome.reason, "insurgent_territorial_threshold");
    assert.equal(res.outcome.finalVp.insurgent, 26);
  });

  it("5068790368: offers opponent an attack after phasing declines combat.declare, and resolves on non-phasing attack or second decline", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
      phase: "military_combat",
      activeTurnRole: "insurgent",
      planets: [
        {
          id: "planet_1",
          controlState: "hegemony_controlled",
          actualController: "neither",
          loyalty: 0,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_1_a",
              planetId: "planet_1",
              military: [
                {
                  kind: "revealed_unit",
                  unitId: "u_ins_1",
                  templateId: "tpl_ins_militia",
                  role: "insurgent",
                  environCombat: 2,
                  mobile: true,
                },
                {
                  kind: "revealed_unit",
                  unitId: "u_heg_1",
                  templateId: "tpl_heg_trooper",
                  role: "hegemony",
                  environCombat: 2,
                  mobile: true,
                },
              ],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("combat-decline-seed", 1, 1));

    const bound = { ...sim, activeDecisionKind: "combat.declare" as const, activeDecisionOwnerRole: "hegemony" as const,
      hasActiveDecision: true };
    const itemPass = step<typeof sim>({ ...sim, activeDecisionKind: "item.respond", hasActiveDecision: true,
      itemResponseContext: { triggerKey: "military:leaders_named", environId: "env_1_a", attackerRole: "hegemony" },
    }, { type: "item.respond", data: { pass: true } }, EnumeratingChanceSource.withFixedChoices([2]));
    assert.equal(itemPass.state.phase, sim.phase);
    assert.equal(itemPass.events.find(e => e.kind === "combat.resolved")?.data["attackerRole"], "hegemony");
    const liveAttack = step(bound, { type: "combat.declare", data: { environId: "env_1_a", attack: true } },
      EnumeratingChanceSource.withFixedChoices([2]));
    assert.equal(liveAttack.events.find(e => e.kind === "combat.resolved")?.data["attackerRole"], "hegemony");
    const livePass = step(bound, { type: "combat.declare", data: { environId: "env_1_a", attack: false } },
      EnumeratingChanceSource.withFixedChoices([]));
    assert.ok(livePass.state.resolvedCombatEnvironIds?.includes("env_1_a"));

    // 1. Phasing (insurgent) declines -> NOT resolved; added to phasingDeclinedCombatEnvironIds
    const afterPhasingDecline = step(
      sim,
      { type: "combat.declare", data: { environId: "env_1_a", attack: false } },
      new RngChanceSource(deriveDecisionRng("combat-decline-seed", 2, 1)),
    );
    assert.equal(afterPhasingDecline.state.resolvedCombatEnvironIds?.includes("env_1_a") ?? false, false);
    assert.equal(afterPhasingDecline.state.phasingDeclinedCombatEnvironIds?.includes("env_1_a"), true);

    // 2. Non-phasing (hegemony) view sees combat.declare offered in LegalActionSpace
    const hegObs = projectSimStateForSide(afterPhasingDecline.state, "hegemony");
    const hegSpace = buildLegalActionSpace(hegObs, rules);
    assert.equal(
      hegSpace.enumerate().some((a) => a.type === "combat.declare" && a.data?.["attack"] === true && a.data?.["environId"] === "env_1_a"),
      true,
      "Non-phasing side must be offered combat.declare after phasing declines",
    );

    // 3a. Non-phasing attacks -> resolves with hegemony as attackerRole
    const afterOppAttack = step(
      afterPhasingDecline.state,
      { type: "combat.declare", data: { environId: "env_1_a", attack: true } },
      EnumeratingChanceSource.withFixedChoices([2]),
    );
    const resolvedEvt = afterOppAttack.events.find((e) => e.kind === "combat.resolved");
    assert.ok(resolvedEvt !== undefined);
    assert.equal(resolvedEvt.data["attackerRole"], "hegemony");
    assert.equal(afterOppAttack.state.resolvedCombatEnvironIds?.includes("env_1_a"), true);
    assert.equal(afterOppAttack.state.phasingDeclinedCombatEnvironIds?.includes("env_1_a"), false);

    // 3b. Non-phasing also declines -> marks environ resolved
    const afterSecondDecline = step(
      afterPhasingDecline.state,
      { type: "combat.declare", data: { environId: "env_1_a", attack: false } },
      new RngChanceSource(deriveDecisionRng("combat-decline-seed", 3, 1)),
    );
    assert.equal(afterSecondDecline.state.resolvedCombatEnvironIds?.includes("env_1_a"), true);
    assert.equal(afterSecondDecline.state.phasingDeclinedCombatEnvironIds?.includes("env_1_a"), false);
  });

  it("5068790370: restricts operative search strength, auto-detection, and combat strictly to selected searcherIds", () => {
    const baseRules = makeRules("star_system", "disabled");
    const rules: PublicRules = {
      ...baseRules,
      catalog: {
        ...baseRules.catalog,
        characters: [
          { id: "op_a", name: "Op A", role: "hegemony", combat: 1, endurance: 2, intelligence: 1 },
          { id: "op_b", name: "Op B", role: "hegemony", combat: 9, endurance: 5, intelligence: 5 },
          { id: "op_target", name: "Target", role: "insurgent", combat: 4, endurance: 4, intelligence: 1 },
        ] as never,
      },
    };
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "hegemony", 1),
      phase: "search",
      activeTurnRole: "insurgent",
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
                  id: "op_a",
                  role: "hegemony",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
                {
                  id: "op_b",
                  role: "hegemony",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
                {
                  id: "op_target",
                  role: "insurgent",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: true,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: null,
                  possessionCount: null,
                  transportId: null,
                  guardedById: null,
                },
              ],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const pending: ObservedStateV2 = { ...obs, viewerRole: "insurgent", hasActiveDecision: true,
      activeDecisionKind: "search.respond", searchResponseContext: {
        environId: "env_1_a", searchType: "operative", searcherIds: ["op_b"],
      } };
    const response = buildLegalActionSpace(pending, rules).enumerate()[0]!;
    assert.equal(response.type, "search.respond");
    const waiting = determinize(pending, rules, {}, deriveDecisionRng("response", 1, 1));
    const hit = step(waiting, response, EnumeratingChanceSource.withFixedChoices([0]));
    assert.equal(hit.state.phase, "search");
    assert.equal(hit.state.searchResponseContext, null);
    assert.deepEqual(hit.state.resolvedSearchKeys, ["env_1_a::operative"]);
    assert.equal(hit.events.find(e => e.kind === "search.resolved")?.data["searchValue"], 5);
    assert.equal(hit.state.activeDecisionKind, "opcombat.engage");
    assert.equal(hit.state.activeDecisionOwnerRole, "hegemony");
    assert.deepEqual(hit.state.operativeCombatContext?.["attackerIds"], ["op_b"]);
    assert.deepEqual(hit.state.operativeCombatContext?.["defenderIds"], ["op_target"]);
    const loaded = loadCampaignPackFromDir(path.resolve("examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const jamRules = { ...rules, catalog: { ...rules.catalog, possessions: loaded.value.possessions.possessions } };
    const jamObs = { ...pending, planets: pending.planets.map(p => ({ ...p, environs: p.environs.map(e => ({
      ...e, operatives: e.operatives.map(op => op.id === "op_target"
        ? { ...op, ownedPossessionIds: ["ecm_scrambler"], possessionCount: 1 } : op),
    })) })) };
    const declared = step<SimState>({ ...determinize(jamObs, jamRules, {}, deriveDecisionRng("jam", 1, 1)),
      activeDecisionKind: "search.declare", activeDecisionOwnerRole: "hegemony", searchResponseContext: null },
      { type: "search.declare", data: { ...pending.searchResponseContext, searchingRole: "hegemony" } },
      EnumeratingChanceSource.withFixedChoices([])).state;
    assert.equal(declared.activeDecisionOwnerRole, "insurgent");
    assert.equal(declared.activeDecisionKind, "search.respond");
    const jam = buildLegalActionSpace(projectSimStateForSide(declared, "insurgent", jamRules), jamRules).enumerate().find(a =>
      (a.data?.["declaredItemIds"] as string[]).includes("ecm_scrambler"));
    assert.ok(jam);
    const jamArea = declared.environs["env_1_a"]!;
    const owner = jamArea.operatives.find(o => o.id === "op_target")!;
    const item = declared.possessions!.find(p => p.id === "ecm_scrambler")!;
    for (const appliesTo of ["owner", "owner_force"] as const) {
      const group: SimState = { ...declared, operativeStatsById: {
        op_target: { intelligence: 1, combat: 2, endurance: 3 }, other: { intelligence: 6, combat: 2, endurance: 3 } },
        environs: { ...declared.environs, [jamArea.id]: { ...jamArea, size: 2, operatives: [...jamArea.operatives,
          { ...owner, id: "other", ownedPossessionIds: [] }] } },
        possessions: [{ ...item, modes: [{ ...item.modes[0]!, effects: [{ kind: "modify_stat",
          stat: "intelligence", delta: 4, appliesTo, duration: "phase" }] }] }] };
      const result: ReturnType<typeof step<SimState>> = step(group, jam, EnumeratingChanceSource.withFixedChoices([5, 0]));
      assert.equal(result.events.find(e => e.kind === "search.resolved")?.data["hidingValue"],
        appliesTo === "owner" ? 6 : 10);
    }
    const jammed = step(declared, jam,
      EnumeratingChanceSource.withFixedChoices([5, 0]));
    assert.equal(jammed.events.find(e => e.kind === "search.resolved")?.data["hidingValue"],
      Number(hit.events.find(e => e.kind === "search.resolved")?.data["hidingValue"]) + 4);
    assert.deepEqual(jammed.state.environs["env_1_a"]!.operatives.find(o => o.id === "op_target")?.ownedPossessionIds, []);
    const miss = step<typeof waiting>({ ...waiting, operativeIntelligenceById: { op_b: 0 },
      operativeStatsById: { ...waiting.operativeStatsById, op_target: {
        ...waiting.operativeStatsById!["op_target"]!, intelligence: 12,
      } } }, { type: "search.respond", data: { declaredItemIds: [], searchValue: 99 } },
      EnumeratingChanceSource.withFixedChoices([5]));
    assert.equal(miss.events.find(e => e.kind === "search.resolved")?.data["found"], false);
    assert.equal(miss.state.phase, "search");
    assert.equal(miss.state.hasActiveDecision, false);

    const sim = determinize(obs, rules, {}, deriveDecisionRng("selected-searcher-seed", 1, 1));
    const area = sim.environs["env_1_a"]!;
    const detached = step<SimState>({ ...sim, environs: { ...sim.environs, [area.id]: {
      ...area, operatives: area.operatives.map(op => op.id === "op_a" ? { ...op, lane: "military_stack" } : op),
    } } }, { type: "search.declare", data: { environId: area.id, searchType: "operative",
      searcherIds: ["op_a"], detachOperativeIds: ["op_a"] } }, EnumeratingChanceSource.withFixedChoices([])).state;
    assert.equal(detached.activeDecisionKind, "search.respond");
    assert.equal(detached.environs[area.id]!.operatives.find(o => o.id === "op_a")?.lane, "mission_stack");
    assert.ok(detached.environs[area.id]!.operatives.every(op => op.detected));
    // Select ONLY op_a (int 1, combat 1); op_b (int 5, combat 9) is NOT selected!
    const res = searchWithoutItems(
      sim,
      { type: "search.declare", data: { environId: "env_1_a", searchType: "operative", searcherIds: ["op_a"] } },
      EnumeratingChanceSource.withFixedChoices([5, 0]),
    );
    const evt = res.events.find((e) => e.kind === "search.resolved");
    assert.ok(evt !== undefined);
    assert.equal(evt.data["searchValue"], 1, "Search value must only count selected op_a (1, not 6)");
    const opB = res.state.environs["env_1_a"]!.operatives.find((o) => o.id === "op_b");
    assert.ok(opB !== undefined, "Unselected op_b must remain untouched");
    assert.equal(opB.detected, true, "Detection spreads across the mission stack");
    assert.equal(opB.wounds, 0, "Unselected op_b must not take search combat wounds");
  });

  it("5068790372: preserves environ actionSection terrain modifiers in military combat (special environ shifts 1-1 to 2-1)", () => {
    const baseRules = makeRules("star_system", "disabled");
    const rules: PublicRules = {
      ...baseRules,
      catalog: {
        ...baseRules.catalog,
        systems: [
          {
            id: "sys_1",
            name: "Sys 1",
            planets: [
              {
                id: "planet_1",
                name: "Planet 1",
                environs: [
                  {
                    id: "env_special",
                    name: "Special Environ",
                    environType: "wilderness",
                    actionSection: "special",
                    size: 4,
                    hidingCapacity: 2,
                    searchModifier: 0,
                  },
                ],
              },
            ],
          },
        ] as never,
      },
    };

    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
      phase: "military_combat",
      activeTurnRole: "insurgent",
      planets: [
        {
          id: "planet_1",
          controlState: "hegemony_controlled",
          actualController: "neither",
          loyalty: 0,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_special",
              planetId: "planet_1",
              military: [
                {
                  kind: "revealed_unit",
                  unitId: "u_ins_str3",
                  templateId: "tpl_ins_heavy",
                  role: "insurgent",
                  environCombat: 3,
                  mobile: true,
                },
                {
                  kind: "revealed_unit",
                  unitId: "u_heg_str3",
                  templateId: "tpl_heg_heavy",
                  role: "hegemony",
                  environCombat: 3,
                  mobile: true,
                },
              ],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("special-terrain-seed", 1, 1));
    assert.equal(sim.environs["env_special"]!.actionSection, "special");

    const officer = {
      id: "leader", role: "insurgent" as const, environId: "env_special", lane: "military_stack" as const,
      detected: false, disabledThisPhase: false, wounds: 1, actedThisTurn: false, ownedPossessionIds: [],
      possessionCount: 0, transportId: null, guardedById: null,
    };
    const pendingLeader: SimState = { ...sim, phase: "military_combat", hasActiveDecision: true,
      activeDecisionOwnerRole: "insurgent", activeDecisionKind: "combat.nameLeader",
      leaderContext: { environId: "env_special", side: "attacker" },
      environs: { env_special: { ...sim.environs["env_special"]!, operatives: [
        { ...officer, lane: "mission_stack" }, { ...officer, id: "opponent", role: "hegemony" },
      ] } }, operativeStatsById: {
        leader: { leadership: 4, combat: 1, intelligence: 1, endurance: 3 },
        opponent: { leadership: 1, combat: 1, intelligence: 1, endurance: 3 },
      } };
    const name = (state: SimState, leaderId: string | null) => step(state,
      { type: "combat.nameLeader", data: { leaderId } }, EnumeratingChanceSource.withFixedChoices([2]));
    const named = name(pendingLeader, "leader").state;
    assert.equal(named.activeDecisionOwnerRole, "hegemony");
    assert.equal(named.leaderContext?.["side"], "defender");
    assert.equal(named.environs["env_special"]!.operatives[0]!.lane, "military_stack");
    assert.equal(named.environs["env_special"]!.operatives[0]!.actedThisTurn, true);
    const item = name(named, null).state;
    assert.equal(item.activeDecisionKind, "item.respond");
    const battle = step(item, { type: "item.respond", data: { pass: true } },
      EnumeratingChanceSource.withFixedChoices([2]));
    assert.equal(battle.state.phase, "military_combat");
    assert.equal(battle.events.find(e => e.kind === "combat.resolved")?.data["attackerRole"], "insurgent");
    assert.equal(battle.state.environs["env_special"]!.operatives[1]!.actedThisTurn, false);
    const unled = name(name(pendingLeader, null).state, null);
    assert.ok(unled.events.some(e => e.kind === "combat.resolved"));
    assert.equal(unled.state.environs["env_special"]!.operatives[0]!.lane, "mission_stack");

    const nominations = step<SimState>({ ...sim, environs: { env_special: { ...sim.environs["env_special"]!,
      operatives: [officer, { ...officer, id: "other" }] } }, operativeStatsById: {
        leader: { leadership: 4, combat: 1, intelligence: 1, endurance: 3 },
        other: { leadership: 1, combat: 1, intelligence: 1, endurance: 3 },
      } }, { type: "combat.declare", data: { environId: "env_special", attack: true } },
      EnumeratingChanceSource.withFixedChoices([2])).state;
    assert.equal(nominations.activeDecisionKind, "combat.nameLeader");
    assert.equal(nominations.activeDecisionOwnerRole, "insurgent");
    const led = step(name(nominations, "leader").state, { type: "item.respond", data: { pass: true } },
      EnumeratingChanceSource.withFixedChoices([2])).state;
    const healed = step({ ...led, phase: "turn_end_heal" }, { type: "advance_phase" },
      EnumeratingChanceSource.withFixedChoices([])).state;
    assert.deepEqual(healed.environs["env_special"]!.operatives.map(o => o.wounds), [1, 0]);

    const affinityRules: PublicRules = { ...rules, catalog: {
      ...rules.catalog,
      units: [{ ...rules.catalog.units[0]!, id: "tpl_ins_heavy", environAffinity: "urban" }],
      systems: rules.catalog.systems.map(sys => ({ ...sys, planets: sys.planets.map(p => ({
        ...p, environs: p.environs.map(e => ({ ...e, actionSection: "urban", environType: "urban" })),
      })) })),
    } };
    const affinity = determinize(obs, affinityRules, {}, deriveDecisionRng("affinity", 1, 1));
    const shifted = resolveBattle(rules, affinity, { type: "combat.declare", data: { environId: "env_special", attack: true } },
      EnumeratingChanceSource.withFixedChoices([3]));
    assert.equal(shifted.events.find(e => e.kind === "combat.resolved")?.data["columnKey"], "2-1");
    assert.equal(shifted.state.units["u_heg_str3"], undefined);

    // Equal strength 3 vs 3, Insurgent attacking in "special" environ without Hegemony leader -> shifted +1 to "2-1".
    // On die 5 (index 4), column "2-1" is "1/3" -> Hegemony strength-3 unit is ELIMINATED!
    const res = resolveBattle(rules,
      sim,
      { type: "combat.declare", data: { environId: "env_special", attack: true } },
      EnumeratingChanceSource.withFixedChoices([4]),
    );
    const evt = res.events.find((e) => e.kind === "combat.resolved");
    assert.ok(evt !== undefined);
    assert.equal(evt.data["columnKey"], "2-1");
    assert.equal(evt.data["attackerLossPoints"], 1);
    assert.equal(evt.data["defenderLossPoints"], 3);
    assert.equal(res.state.units["u_heg_str3"], undefined, "Hegemony strength-3 unit must be eliminated by 1/3 on 2-1");
    assert.ok(res.state.units["u_ins_str3"] !== undefined, "Insurgent strength-3 unit must survive 1 loss point");
  });

  it("5068849371: resolves operative-only foot movement (moves operative, consumes movement, clears detected)", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
      phase: "movement",
      activeTurnRole: "insurgent",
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
                  id: "op_runner",
                  role: "insurgent",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: true,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
              ],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
            {
              id: "env_1_b",
              planetId: "planet_1",
              military: [],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("op-foot-move-seed", 1, 1));
    const res = step(
      sim,
      {
        type: "ops.move",
        data: {
          mode: "foot",
          originEnvironId: "env_1_a",
          destinationEnvironId: "env_1_b",
          passengerIds: ["op_runner"],
        },
      },
      new RngChanceSource(deriveDecisionRng("op-foot-move-seed", 2, 1)),
    );

    assert.equal(res.state.environs["env_1_a"]!.operatives.length, 0);
    assert.equal(res.state.environs["env_1_b"]!.operatives.length, 1);
    const movedOp = res.state.environs["env_1_b"]!.operatives[0]!;
    assert.equal(movedOp.id, "op_runner");
    assert.equal(movedOp.environId, "env_1_b");
    assert.equal(movedOp.actedThisTurn, true);
    assert.equal(movedOp.detected, false, "Surface/foot movement must clear detected");
    assert.equal(res.events.some((e) => e.kind === "operative.moved"), true);

    // Attempting to move the same operative again in the same segment must be rejected/no-op
    const resAgain = step(
      res.state,
      {
        type: "ops.move",
        data: {
          mode: "foot",
          originEnvironId: "env_1_b",
          destinationEnvironId: "env_1_a",
          passengerIds: ["op_runner"],
        },
      },
      new RngChanceSource(deriveDecisionRng("op-foot-move-seed", 3, 1)),
    );
    assert.equal(resAgain.state.environs["env_1_b"]!.operatives.length, 1);
    assert.equal(resAgain.state.environs["env_1_a"]!.operatives.length, 0);
  });

  it("5068849376: preserves configured tableOverrides in rollout military combat", () => {
    const baseRules = makeRules("star_system", "disabled");
    const rules: PublicRules = {
      ...baseRules,
      ruleset: {
        ...baseRules.ruleset,
        tableOverrides: {
          militaryCrt: {
            "1-1:1": "0/9",
          },
        },
      },
    };

    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
      phase: "military_combat",
      activeTurnRole: "insurgent",
      planets: [
        {
          id: "planet_1",
          controlState: "hegemony_controlled",
          actualController: "neither",
          loyalty: 0,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_1_a",
              planetId: "planet_1",
              military: [
                {
                  kind: "revealed_unit",
                  unitId: "u_ins_str3",
                  templateId: "tpl_ins_heavy",
                  role: "insurgent",
                  environCombat: 3,
                  mobile: true,
                },
                {
                  kind: "revealed_unit",
                  unitId: "u_heg_str3",
                  templateId: "tpl_heg_heavy",
                  role: "hegemony",
                  environCombat: 3,
                  mobile: true,
                },
              ],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("override-crt-seed", 1, 1));
    const area = sim.environs["env_1_a"]!;
    const units = ["insurgent", "hegemony"].flatMap(role => [true, false].map(mobile => ({
      ...sim.units[area.unitIds[0]!]!, role: role as "insurgent" | "hegemony", mobile,
      environCombat: 1, id: role + (mobile ? "_mobile" : "_static"),
    })));
    const pending = step<SimState>({ ...sim, tableOverrides: { militaryCrt: { "1-1:1": "1/1" } },
      units: Object.fromEntries(units.map(u => [u.id, u])),
      environs: { [area.id]: { ...area, unitIds: units.map(u => u.id) } } },
      { type: "combat.declare", data: { environId: area.id, attack: true } },
      EnumeratingChanceSource.withFixedChoices([0])).state;
    const choices = (s: SimState) => buildLegalActionSpace(
      projectSimStateForSide(s, s.activeDecisionOwnerRole!, rules), rules).enumerate();
    assert.equal(pending.activeDecisionKind, "loss.allocate");
    assert.equal(pending.activeDecisionOwnerRole, "insurgent");
    assert.equal(choices(pending).length, 2);
    const chooseStatic = (s: SimState) => step(s, choices(s).find(a =>
      (a.data?.["unitIds"] as string[])[0]?.endsWith("_static"))!, EnumeratingChanceSource.withFixedChoices([])).state;
    const second = chooseStatic(pending);
    assert.equal(second.activeDecisionOwnerRole, "hegemony");
    assert.equal(choices(second).length, 2);
    assert.equal(Object.keys(second.units).length, 4);
    assert.deepEqual(Object.keys(chooseStatic(second).units).sort(), ["hegemony_mobile", "insurgent_mobile"]);
    // Equal strength 3 vs 3 on die 1 (index 0): default 1-1:1 is "4/0", override is "0/9"!
    const res = resolveBattle(rules,
      sim,
      { type: "combat.declare", data: { environId: "env_1_a", attack: true } },
      EnumeratingChanceSource.withFixedChoices([0]),
    );
    const evt = res.events.find((e) => e.kind === "combat.resolved");
    assert.ok(evt !== undefined);
    assert.equal(evt.data["attackerLossPoints"], 0);
    assert.equal(evt.data["defenderLossPoints"], 9);
    assert.ok(res.state.units["u_ins_str3"] !== undefined);
    assert.equal(res.state.units["u_heg_str3"], undefined);
  });

  it("5068849381: includes transportId and pilotId on hq.initiateRelocation actions accepted by handleHqInitiateRelocation()", () => {
    const baseRules = makeRules("province", "relocatable_extension");
    const rules: PublicRules = {
      ...baseRules,
      catalog: {
        ...baseRules.catalog,
        characters: [
          {
            id: "op_pilot",
            name: "Pilot",
            role: "insurgent",
            combat: 2,
            endurance: 3,
            intelligence: 2,
            navigation: 2,
            leadership: 1,
          },
        ] as never,
      },
    };
    const baseObs = makeObservedFixture("province", "relocatable_extension", "insurgent", 2);
    const envOrigin = baseObs.planets[0]!.environs[0]!;
    const envDest = baseObs.planets[1]!.environs[0]!;
    const obs: ObservedStateV2 = {
      ...baseObs,
      phase: "hq_transit_init",
      activeTurnRole: "insurgent",
      hq: {
        mode: "relocatable_extension",
        role: "insurgent",
        destroyed: false,
        locationEnvironId: envOrigin.id,
        locationPlanetId: envOrigin.planetId,
        hqRevealed: false,
        inTransitDestinationPlanetId: null,
        cooldownRemainingPlayerTurns: 0,
        privateBalance: 6,
      },
      planets: baseObs.planets.map((p, idx) =>
        idx === 0
          ? {
              ...p,
              environs: [
                {
                  ...envOrigin,
                  operatives: [
                    {
                      id: "op_pilot",
                      role: "insurgent",
                      environId: envOrigin.id,
                      lane: "mission_stack",
                      wounds: 0,
                      detected: false,
                      actedThisTurn: false,
                      disabledThisPhase: false,
                      ownedPossessionIds: [],
                      possessionCount: 0,
                      transportId: "tr_courier",
                      guardedById: null,
                    },
                  ],
                },
              ],
            }
          : {
              ...p,
              environs: [{ ...envDest, military: [] }],
            },
      ),
    };

    const actions = buildLegalActionSpace(obs, rules, {
      kind: "hq.initiateRelocation",
      context: {},
    }).enumerate();
    const blocked: PublicRules = { ...rules, catalog: { ...rules.catalog, systems: [{
      id: "sys", planets: [{ id: envDest.planetId, environs: [{ id: envDest.id, isHqEligible: false }] }],
    }] as never } };
    const setupSites = buildLegalActionSpace(obs, blocked, { kind: "hq.setupSelect", context: {} }).enumerate();
    assert.ok(setupSites.length > 0);
    for (const tier of ["province", "galactic"] as const) {
      const start = determinize({ ...obs, tier, turn: 1, phase: "setup_hq_select", activeDecisionKind: "hq.setupSelect",
        hasActiveDecision: true }, blocked, {}, deriveDecisionRng("hq-start", 1, 1));
      const placed = step<SimState>({ ...start, hq: { ...start.hq, locationEnvironId: null, locationPlanetId: null } },
        setupSites[0]!, EnumeratingChanceSource.withFixedChoices([])).state;
      assert.equal(placed.hq.locationEnvironId, setupSites[0]!.data?.["environId"]);
      assert.equal(placed.hq.locationPlanetId, placed.environs[placed.hq.locationEnvironId!]!.planetId);
      assert.equal(placed.turn, 1);
      assert.equal(placed.phase, tier === "province" ? "reinforcements_and_fp" : "setup_deploy_hegemony");
      if (tier === "galactic") {
        let current = placed;
        for (const role of ["hegemony", "insurgent"] as const) {
          const view = projectSimStateForSide(current, role, blocked);
          const deploy = buildLegalActionSpace(view, blocked).enumerate()[0]!;
          assert.equal(deploy.type, "galactic.setupDeploy");
          current = step(current, deploy, EnumeratingChanceSource.withFixedChoices([])).state;
        }
        assert.equal(current.phase, "galactic_event");
        assert.equal(current.hq.locationEnvironId, placed.hq.locationEnvironId);
      }
    }
    assert.ok(setupSites.every(a => a.data?.["environId"] !== envDest.id));
    const prompt = { kind: "hq.initiateRelocation" as const, context: { eligibleEnvironIds: [] } };
    for (const space of [buildLegalActionSpace(obs, rules, prompt), buildLegalActionSpace(obs, blocked),
      buildLegalActionSpace(obs, blocked, { ...prompt, context: { eligibleEnvironIds: [envDest.id] } })]) {
      assert.ok(!space.enumerate().some(a => a.type === prompt.kind && !a.data?.["pass"]));
    }
    const relocAction = actions.find((a) => a.type === "hq.initiateRelocation" && a.data?.["pass"] !== true);
    assert.ok(relocAction !== undefined, "Expected non-pass hq.initiateRelocation action");
    assert.equal(relocAction.data?.["transportId"], "tr_courier");
    assert.equal(relocAction.data?.["pilotId"], "op_pilot");
    assert.equal(relocAction.data?.["destinationEnvironId"], envDest.id);

    const hqState = {
      ...createInitialHqState({
        tier: "province",
        mode: "relocatable_extension",
        startingPrivateBalance: 6,
      }),
      locationEnvironId: envOrigin.id,
      locationPlanetId: envOrigin.planetId,
    };
    const res = handleHqInitiateRelocation(
      hqState,
      {
        destinationEnvironId: relocAction.data!["destinationEnvironId"] as string,
        transportId: relocAction.data!["transportId"] as string,
        pilotId: relocAction.data!["pilotId"] as string,
      },
      {
        sites: [
          {
            environId: envOrigin.id,
            planetId: envOrigin.planetId,
            systemId: "sys_1",
            hqForbiddenSystem: false,
            isPopulationHomeworld: false,
            hasActiveSecret: false,
            isHqEligible: true,
            occupiedByHegemonyMilitary: false,
            previouslySwept: false,
            hidingCapacity: 2,
            searchModifier: 0,
          },
          {
            environId: envDest.id,
            planetId: envDest.planetId,
            systemId: "sys_1",
            hqForbiddenSystem: false,
            isPopulationHomeworld: false,
            hasActiveSecret: false,
            isHqEligible: true,
            occupiedByHegemonyMilitary: false,
            previouslySwept: false,
            hidingCapacity: 2,
            searchModifier: 0,
          },
        ],
        transports: [
          {
            transportId: "tr_courier",
            pilotId: "op_pilot",
            pilotNavigation: 2,
            pilotOwnsTransport: true,
            transportDamaged: false,
          },
        ],
        currentTurn: 1,
        currentPlayerTurnOrdinal: 1,
        isStartOfInsurgentCharacterMovement: true,
      },
      { kind: "undetected" },
    );
    assert.equal(res.ok, true, `Expected handleHqInitiateRelocation acceptance, got ${JSON.stringify(res)}`);
  });

  it("5068849386: expires temporary military combat disclosure on surviving concealed units (rotating concealedHandle)", () => {
    const baseRules = makeRules("star_system", "disabled");
    const rules: PublicRules = {
      ...baseRules,
      catalog: {
        ...baseRules.catalog,
        units: [
          {
            id: "tpl_heg_heavy",
            name: "Heg Heavy",
            role: "hegemony",
            environCombat: 3,
            mobile: true,
            hiddenStrength: true,
            forcePointCost: 3,
            availableTiers: ["star_system"],
          },
        ] as never,
      },
    };

    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
      phase: "military_combat",
      activeTurnRole: "insurgent",
      planets: [
        {
          id: "planet_1",
          controlState: "hegemony_controlled",
          actualController: "neither",
          loyalty: 0,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_1_a",
              planetId: "planet_1",
              military: [
                {
                  kind: "revealed_unit",
                  unitId: "u_ins_str3",
                  templateId: "tpl_ins_heavy",
                  role: "insurgent",
                  environCombat: 3,
                  mobile: true,
                },
                {
                  kind: "concealed_stack",
                  role: "hegemony",
                  environId: "env_1_a",
                  count: 1,
                  handle: "c_initial_1",
                  firstObservedSeq: 0,
                },
              ],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const sim = determinize(
      obs,
      rules,
      { concealedUnits: { "env_1_a::hegemony": ["tpl_heg_heavy"] } },
      deriveDecisionRng("reconceal-combat-seed", 1, 1),
    );
    // Equal strength 3 vs 3 on die 3 (index 2): 1-1:3 is "2/1" -> neither strength-3 unit is eliminated!
    const res = step(
      sim,
      { type: "combat.declare", data: { environId: "env_1_a", attack: true } },
      EnumeratingChanceSource.withFixedChoices([2]),
    );

    const postObs = projectSimStateForSide(res.state, "insurgent");
    const hegMil = postObs.planets[0]!.environs[0]!.military.filter((m) => m.role === "hegemony");
    assert.equal(hegMil.length, 1);
    assert.equal(hegMil[0]!.kind, "concealed_stack", "Surviving concealed defender must reconceal after combat");
    if (hegMil[0]!.kind === "concealed_stack") {
      assert.notEqual(hegMil[0]!.handle, "c_initial_1", "Reconcealed stack handle must rotate");
    }
  });

  it("5068903242: resolves intra-planet detection for same-planet transport movement on enemy planet with up PDB", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
      phase: "movement",
      activeTurnRole: "insurgent",
      planets: [
        {
          id: "planet_1",
          controlState: "hegemony_controlled",
          actualController: "hegemony",
          loyalty: 2,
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
                  id: "op_pilot",
                  role: "insurgent",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: "tr_1",
                  guardedById: null,
                },
              ],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
            {
              id: "env_1_b",
              planetId: "planet_1",
              military: [],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("intra-transport-det-seed", 1, 1));
    let chanceCalls = 0;
    const detectHitChance = {
      resolve<T>(node: import("../../engine/rules/forward-model/types.js").ChanceNode<T>): T {
        chanceCalls += 1;
        // Evasion 3, die 4 (index 3) => "D*" (detected!)
        return node.outcomes[3]!.value;
      },
    };

    const res = step(
      sim,
      {
        type: "ops.move",
        data: {
          mode: "transport",
          originEnvironId: "env_1_a",
          destinationEnvironId: "env_1_b",
          pilotId: "op_pilot",
          passengerIds: ["op_pilot"],
          transportId: "tr_1",
        },
      },
      detectHitChance,
    );
    assert.equal(chanceCalls, 1, "Same-planet transport on enemy up PDB must consult ChanceSource");
    assert.equal(res.events.some((e) => e.kind === "detection.resolved" && e.data["leg"] === "intra_planet"), true);
    const landed = res.state.environs["env_1_b"]!.operatives.find((o) => o.id === "op_pilot");
    assert.ok(landed !== undefined);
    assert.equal(landed.detected, true, "Detection hit must mark operative detected on landing");
    assert.equal(landed.transportId, "tr_1");
    const origin = sim.environs["env_1_a"]!;
    const pilot = origin.operatives[0]!;
    const damaged = step<SimState>({ ...sim, environs: { ...sim.environs, [origin.id]: { ...origin,
      operatives: [{ ...pilot, detected: true, transportDamaged: true }] } } },
      { type: "ops.move", data: { mode: "transport", originEnvironId: origin.id,
        destinationEnvironId: "env_1_b", pilotId: pilot.id, passengerIds: [pilot.id], transportId: "tr_1",
        maneuver: 2, pilotNavigation: 1 } }, detectHitChance);
    assert.equal(damaged.events.find(e => e.kind === "detection.resolved")?.data["outcome"], "E");
    assert.ok(!damaged.state.environs["env_1_b"]!.operatives.some(o => o.id === pilot.id));
    const partner = { ...pilot, id: "partner", transportId: null, ownedPossessionIds: [] };
    const rearrange: SimState = { ...sim, phase: "mission", activeTurnRole: pilot.role,
      activeDecisionOwnerRole: pilot.role, hasActiveDecision: true, activeDecisionKind: "missions.rearrange",
      environs: { ...sim.environs, [origin.id]: { ...origin, operatives: [
        { ...pilot, transportDamaged: true, ownedPossessionIds: ["weapon"] }, partner] } } };
    const confirm = buildLegalActionSpace(projectSimStateForSide(rearrange, pilot.role, rules), rules).enumerate()[0]!;
    assert.equal(confirm.type, "missions.rearrange");
    assert.equal(step(rearrange, confirm, detectHitChance).state.activeDecisionKind, "missions.assign");
    const transfers = buildLegalActionSpace(projectSimStateForSide(rearrange, pilot.role, rules), rules);
    const both = { type: "missions.rearrange", data: {
      possessionAssignments: { weapon: partner.id }, transportAssignments: { tr_1: partner.id },
    } };
    assert.ok(transfers.contains(both));
    assert.equal(transfers.enumerate().length, 4);
    assert.ok(transfers.enumerate().every(a => transfers.contains(a)));
    const swapView = projectSimStateForSide({ ...rearrange, environs: { ...rearrange.environs,
      [origin.id]: { ...origin, operatives: [pilot, { ...partner, transportId: "tr_2" }] } } }, pilot.role, rules);
    const swap = { type: "missions.rearrange", data: { possessionAssignments: {},
      transportAssignments: { tr_1: partner.id, tr_2: pilot.id } } };
    assert.ok(buildLegalActionSpace(swapView, rules).contains(swap));
    const locked = { ...rules, catalog: { ...rules.catalog, transports: [
      { id: "tr_1", exclusivePilotId: pilot.id } as never] } };
    assert.ok(!buildLegalActionSpace(swapView, locked).contains(swap));
    const assigned = step(rearrange, both, detectHitChance).state;
    assert.equal(assigned.phase, "mission");
    const recipient = assigned.environs[origin.id]!.operatives[1]!;
    assert.deepEqual(recipient.ownedPossessionIds, ["weapon"]);
    assert.equal(recipient.transportId, "tr_1");
    assert.equal(recipient.transportDamaged, true);
    for (const detectedPilot of [true, false]) {
      const detected = step<SimState>({ ...sim, environs: { ...sim.environs, [origin.id]: { ...origin,
        operatives: [{ ...pilot, detected: detectedPilot },
          { ...pilot, id: "passenger", transportId: null, detected: !detectedPilot }],
      } } }, { type: "ops.move", data: { mode: "transport", originEnvironId: origin.id,
        destinationEnvironId: "env_1_b", pilotId: pilot.id, passengerIds: ["passenger"],
        transportId: "tr_1", maneuver: 2, pilotNavigation: 1 } }, detectHitChance);
      assert.equal(detected.events.find(e => e.kind === "detection.resolved")?.data["outcome"], "Dd");
      assert.equal(detected.state.environs["env_1_b"]!.operatives.find(o => o.id === pilot.id)!.transportId, null);
    }
  });

  it("5068903246: lands accompanying operatives in mission_stack with detected=true when escort is destroyed by PDB defense fire", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 2),
      phase: "movement",
      activeTurnRole: "insurgent",
      planets: [
        {
          id: "planet_1",
          controlState: "insurgent_controlled",
          actualController: "insurgent",
          loyalty: -2,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_1_a",
              planetId: "planet_1",
              military: [
                {
                  kind: "revealed_unit",
                  unitId: "u_esc_1",
                  templateId: "tpl_ins_militia",
                  role: "insurgent",
                  environCombat: 1,
                  mobile: true,
                },
              ],
              operatives: [
                {
                  id: "op_escorted",
                  role: "insurgent",
                  environId: "env_1_a",
                  lane: "military_stack",
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
              ],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
        {
          id: "planet_2",
          controlState: "hegemony_controlled",
          actualController: "hegemony",
          loyalty: 2,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_2_a",
              planetId: "planet_2",
              military: [],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("escort-destroyed-seed", 1, 1));
    // Arrival PDB Level 1 (1-1), die 2 (index 1) => 1 movingUnitLoss destroys u_esc_1
    const res = fireAtMove(rules,
      sim,
      {
        type: "ops.move",
        data: {
          mode: "military_escort",
          originEnvironId: "env_1_a",
          destinationEnvironId: "env_2_a",
          escortUnitIds: ["u_esc_1"],
          cohortIds: ["u_esc_1", "op_escorted"],
        },
      },
      EnumeratingChanceSource.withFixedChoices([1]),
    );

    assert.equal(res.state.units["u_esc_1"], undefined, "Strength-1 escort must be eliminated by arrival defense fire");
    assert.equal(res.state.environs["env_1_a"]!.operatives.length, 0);
    const landedOp = res.state.environs["env_2_a"]!.operatives.find((o) => o.id === "op_escorted");
    assert.ok(landedOp !== undefined, "Accompanying operative must still land at dstEnv");
    assert.equal(landedOp.lane, "mission_stack");
    assert.equal(landedOp.detected, true);
    assert.equal(landedOp.actedThisTurn, false, "Military-escort passenger preserves passive actedThisTurn=false");
  });

  it("5068903249: derives destinationPlanetId from destinationEnvironId on hq.initiateRelocation", () => {
    const rules = makeRules("province", "relocatable_extension");
    const baseObs = makeObservedFixture("province", "relocatable_extension", "insurgent", 2);
    const envOrigin = baseObs.planets[0]!.environs[0]!;
    const envDest = baseObs.planets[1]!.environs[0]!;
    const obs: ObservedStateV2 = {
      ...baseObs,
      phase: "hq_transit_init",
      activeTurnRole: "insurgent",
      hq: {
        mode: "relocatable_extension",
        role: "insurgent",
        destroyed: false,
        locationEnvironId: envOrigin.id,
        locationPlanetId: envOrigin.planetId,
        hqRevealed: false,
        inTransitDestinationPlanetId: null,
        cooldownRemainingPlayerTurns: 0,
        privateBalance: 6,
      },
    };
    const sim = determinize(obs, rules, {}, deriveDecisionRng("hq-derive-planet-seed", 1, 1));
    const res = step(
      sim,
      {
        type: "hq.initiateRelocation",
        data: {
          destinationEnvironId: envDest.id,
          transportId: "tr_1",
          pilotId: "op_1",
        },
      },
      EnumeratingChanceSource.withFixedChoices([1]),
    );
    assert.equal(res.state.hq.inTransitDestinationEnvironId, envDest.id);
    assert.equal(res.state.hq.inTransitDestinationPlanetId, envDest.planetId);
    assert.equal(res.events.some((e) => e.kind === "hq.relocation_initiated"), true);
  });

  it("5068903253: clears disabledThisPhase on all operatives when advancing to a new phase", () => {
    const rules = makeRules("star_system", "disabled");
    const baseObs = makeObservedFixture("star_system", "disabled", "insurgent", 1);
    const envId = baseObs.planets[0]!.environs[0]!.id;
    const obs: ObservedStateV2 = {
      ...baseObs,
      phase: "military_combat",
      activeTurnRole: "insurgent",
      planets: [
        {
          ...baseObs.planets[0]!,
          environs: [
            {
              ...baseObs.planets[0]!.environs[0]!,
              operatives: [
                {
                  id: "op_disabled",
                  role: "insurgent",
                  environId: envId,
                  lane: "mission_stack",
                  wounds: 1,
                  detected: true,
                  actedThisTurn: true,
                  disabledThisPhase: true,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
              ],
            },
          ],
        },
      ],
    };
    const sim = determinize(obs, rules, {}, deriveDecisionRng("clear-disabled-seed", 1, 1));
    assert.equal(sim.environs[envId]!.operatives[0]!.disabledThisPhase, true);

    const res = step(
      sim,
      { type: "advance_phase" },
      new RngChanceSource(deriveDecisionRng("clear-disabled-seed", 2, 1)),
    );
    assert.equal(res.state.phase, "search");
    assert.equal(
      res.state.environs[envId]!.operatives[0]!.disabledThisPhase,
      false,
      "Advancing from military_combat to search must clear disabledThisPhase",
    );
  });

  it("5068952585: limits search.declare pass to the selected environ while keeping other searchable environs open", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "hegemony", 1),
      phase: "search",
      activeTurnRole: "insurgent",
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
                  id: "op_heg_1",
                  role: "hegemony",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
                {
                  id: "op_ins_1",
                  role: "insurgent",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: true,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: null,
                  possessionCount: null,
                  transportId: null,
                  guardedById: null,
                },
              ],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
            {
              id: "env_1_b",
              planetId: "planet_1",
              military: [],
              operatives: [
                {
                  id: "op_heg_2",
                  role: "hegemony",
                  environId: "env_1_b",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
                {
                  id: "op_ins_2",
                  role: "insurgent",
                  environId: "env_1_b",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: true,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: null,
                  possessionCount: null,
                  transportId: null,
                  guardedById: null,
                },
              ],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("search-pass-env-seed", 1, 1));
    // Passing on env_1_a consumes ONLY env_1_a and stays in "search" so env_1_b can still be searched!
    const afterPass1 = step(
      sim,
      { type: "search.declare", data: { pass: true, environId: "env_1_a" } },
      new RngChanceSource(deriveDecisionRng("search-pass-env-seed", 2, 1)),
    );
    assert.equal(afterPass1.state.phase, "search", "Must remain in search while env_1_b is still searchable");
    assert.equal(afterPass1.state.resolvedSearchKeys?.includes("env_1_a::operative"), true);
    assert.equal(afterPass1.state.resolvedSearchKeys?.includes("env_1_b::operative") ?? false, false);

    // Searching env_1_b still executes cleanly
    const afterSearch2 = searchWithoutItems(
      afterPass1.state,
      { type: "search.declare", data: { environId: "env_1_b", searchType: "operative" } },
      EnumeratingChanceSource.withFixedChoices([0]),
    );
    assert.equal(afterSearch2.events.some((e) => e.kind === "search.resolved" && e.data["environId"] === "env_1_b"), true);
  });

  it("resumes defense fire, allocates transit losses and lands survivors before more movement", () => {
    const rules = makeRules("star_system", "disabled");
    const obs = makeObservedFixture("star_system", "disabled", "hegemony", 2);
    const sim = determinize({ ...obs, phase: "movement", activeTurnRole: "insurgent",
      activeDecisionKind: "base.fire", hasActiveDecision: true,
      transit: { planetId: "planet_1", destinationEnvironId: "env_2_b", cohortCount: 2 } },
      { ...rules, catalog: { ...rules.catalog, units: rules.catalog.units.filter(u => u.environCombat === 2) } },
      {}, deriveDecisionRng("transit", 1, 1));
    const decline = { type: "base.fire", data: { fire: false } };
    const none = EnumeratingChanceSource.withFixedChoices([]);
    const arrival = step(sim, decline, none).state;
    assert.equal(arrival.activeDecisionKind, "base.fire");
    assert.equal(arrival.transit?.planetId, "planet_2");
    assert.equal(step(arrival, decline, none).state.environs["env_2_b"]!.unitIds.length, 2);
    const fired = step(sim, { type: "base.fire", data: { fire: true } },
      EnumeratingChanceSource.withFixedChoices([3])).state;
    assert.equal(fired.planets["planet_1"]!.pdbStatus, "down");
    assert.equal(fired.activeDecisionKind, "loss.allocateTransit");
    const choices = buildLegalActionSpace(projectSimStateForSide(fired, "insurgent", rules), rules).enumerate();
    assert.equal(choices.length, 2);
    const afterLoss = step(fired, choices[0]!, none).state;
    const landed = step(afterLoss, decline, none).state;
    assert.equal(landed.activeDecisionKind, "ops.move");
    assert.equal(landed.phase, "movement");
    assert.equal(landed.environs["env_2_b"]!.unitIds.length, 1);
    assert.equal(landed.transit, null);
  });

  it("requires Galactic observers on the destination planet and detects arrivals one time in six", () => {
    const rules = makeRules("galactic", "relocatable_extension");
    const obs = makeObservedFixture("galactic", "relocatable_extension", "insurgent", 2);
    const sim = determinize({ ...obs, activeTurnRole: "hegemony", turnSlot: 2, phase: "end_of_player_turn" },
      rules, {}, deriveDecisionRng("hq-odds", 1, 1));
    const transit: SimState = { ...sim, hq: { ...sim.hq, hqRevealed: true, departureDetected: false,
      inTransitDestinationPlanetId: "planet_2", inTransitDestinationEnvironId: "env_2_b" } };
    const branches = (s: SimState) => new EnumeratingChanceSource().enumerateBranches(chance =>
      step(s, { type: "advance_phase" }, chance).state.hq.hqRevealed);
    assert.equal(branches(transit).find(b => b.result)?.probability, 1 / 6);
    const silent = branches({ ...transit, environs: { ...sim.environs,
      env_2_a: { ...sim.environs["env_2_a"]!, unitIds: [] } } });
    assert.deepEqual(silent, [{ result: false, probability: 1, choices: [] }]);
  });

  it("5068952589: records detected_transport_arrival on unrevealed HQ relocation without confirming HQ", () => {
    const rules = makeRules("province", "relocatable_extension");
    const baseObs = makeObservedFixture("province", "relocatable_extension", "insurgent", 2);
    const envOrigin = baseObs.planets[0]!.environs[0]!;
    const envDest = baseObs.planets[1]!.environs[0]!;
    const obs: ObservedStateV2 = {
      ...baseObs,
      phase: "end_of_player_turn",
      activeTurnRole: "hegemony",
      hq: {
        mode: "relocatable_extension",
        role: "insurgent",
        destroyed: false,
        locationEnvironId: envOrigin.id,
        locationPlanetId: envOrigin.planetId,
        hqRevealed: false,
        inTransitDestinationPlanetId: envDest.planetId,
        cooldownRemainingPlayerTurns: 4,
        privateBalance: 4,
      },
      planets: baseObs.planets.map((p, idx) =>
        idx === 1 ? { ...p, environs: p.environs.map((e) => ({ ...e, military: [] })) } : p,
      ),
    };
    const sim = determinize(
      obs,
      rules,
      {
        hqLocationEnvironId: envOrigin.id,
        hqLocationPlanetId: envOrigin.planetId,
        hqRevealed: false,
        hqInTransitDestinationEnvironId: envDest.id,
        hqInTransitDestinationPlanetId: envDest.planetId,
      },
      deriveDecisionRng("hq-arr-detect-seed", 1, 1),
    );

    // Force arrivalDetected = true (Bernoulli outcome index 0 = true)
    const res = step(
      sim,
      { type: "advance_phase" },
      EnumeratingChanceSource.withFixedChoices([0]),
    );
    assert.equal(res.state.hq.hqRevealed, false, "Unrevealed HQ must stay unrevealed");
    const hegView = projectSimStateForSide(res.state, "hegemony");
    assert.equal(hegView.hq.mode, "relocatable_extension");
    if (hegView.hq.mode === "relocatable_extension" && hegView.hq.role === "hegemony") {
      const arrFact = hegView.hq.immutableFacts.find((f) => f.kind === "detected_transport_arrival");
      assert.ok(arrFact !== undefined, "Hegemony must receive detected_transport_arrival fact");
      assert.equal(arrFact.planetId, envDest.planetId);
      assert.equal(
        hegView.hq.immutableFacts.some((f) => f.kind === "hq_confirmed"),
        false,
        "Unrevealed HQ arrival must NOT emit hq_confirmed",
      );
    }
  });

  it("5068952595: applies active healing on turn.heal with medicOperativeId and skips healing on pass", () => {
    const rules = makeRules("star_system", "disabled");
    const baseObs = makeObservedFixture("star_system", "disabled", "insurgent", 1);
    const envId = baseObs.planets[0]!.environs[0]!.id;
    const obs: ObservedStateV2 = {
      ...baseObs,
      phase: "turn_start_heal",
      activeTurnRole: "insurgent",
      planets: [
        {
          ...baseObs.planets[0]!,
          environs: [
            {
              ...baseObs.planets[0]!.environs[0]!,
              operatives: [
                {
                  id: "op_medic",
                  role: "insurgent",
                  environId: envId,
                  lane: "mission_stack",
                  wounds: 1,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
                {
                  id: "op_wounded",
                  role: "insurgent",
                  environId: envId,
                  lane: "mission_stack",
                  wounds: 2,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
              ],
            },
          ],
        },
      ],
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("turn-heal-seed", 1, 1));

    // 1. turn.heal with medicOperativeId heals same-stack friendly operatives and advances to movement
    const healRes = step(
      sim,
      { type: "turn.heal", data: { medicOperativeId: "op_medic" } },
      new RngChanceSource(deriveDecisionRng("turn-heal-seed", 2, 1)),
    );
    assert.equal(healRes.state.phase, "movement");
    assert.equal(healRes.state.environs[envId]!.operatives.find((o) => o.id === "op_medic")!.wounds, 0);
    assert.equal(healRes.state.environs[envId]!.operatives.find((o) => o.id === "op_wounded")!.wounds, 0);
    assert.equal(healRes.events.some((e) => e.kind === "turn.active_healing"), true);

    // 2. turn.heal with pass: true leaves wounds untouched and advances to movement
    const passRes = step(
      sim,
      { type: "turn.heal", data: { pass: true } },
      new RngChanceSource(deriveDecisionRng("turn-heal-seed", 3, 1)),
    );
    assert.equal(passRes.state.phase, "movement");
    assert.equal(passRes.state.environs[envId]!.operatives.find((o) => o.id === "op_medic")!.wounds, 1);
    assert.equal(passRes.state.environs[envId]!.operatives.find((o) => o.id === "op_wounded")!.wounds, 2);
  });

  it("offers Hegemony each camp sweep once and restores assignment after a pass", () => {
    const rules = makeRules("star_system", "disabled");
    const base = makeObservedFixture("star_system", "disabled", "hegemony", 1);
    const obs: ObservedStateV2 = { ...base, phase: "mission", activeTurnRole: "insurgent",
      activeDecisionKind: "camp.sweep", hasActiveDecision: true,
      campSweepContext: { eligibleEnvironIds: ["env_1_a", "env_1_b"] },
      planets: base.planets.map(p => ({ ...p, environs: p.environs.map(e => ({ ...e,
        hasInsurgentCamp: true, military: [1, 2].map(i => ({ kind: "revealed_unit", role: "hegemony",
          unitId: e.id + i, templateId: "guard", environCombat: 3, mobile: true })),
      })) })),
    };
    const actions = buildLegalActionSpace(obs, rules).enumerate();
    assert.equal(actions.length, 3);
    const sim = determinize(obs, rules, {}, deriveDecisionRng("sweep", 1, 1));
    const sweep = step<SimState>({ ...sim, activeDecisionKind: "missions.rearrange", campSweepContext: null },
      { type: "missions.rearrange", data: {} }, EnumeratingChanceSource.withFixedChoices([])).state;
    assert.equal(sweep.activeDecisionKind, "camp.sweep");
    assert.equal(sweep.activeDecisionOwnerRole, "hegemony");
    assert.deepEqual(sweep.campSweepContext, sim.campSweepContext);
    const chance = EnumeratingChanceSource.withFixedChoices([]);
    const next = step<SimState>({ ...sim, environs: { ...sim.environs,
      env_1_a: { ...sim.environs["env_1_a"]!, size: 3 } } },
      actions.find(a => a.data?.["environId"] === "env_1_a")!, chance).state;
    assert.equal(next.environs["env_1_a"]!.hasInsurgentCamp, false);
    assert.deepEqual(next.campSweepContext?.["eligibleEnvironIds"], ["env_1_b"]);
    const view = projectSimStateForSide(next, "insurgent", rules);
    assert.equal(view.campSweepContext, null);
    assert.equal(view.planets[0]!.environs[0]!.military.filter(m => m.kind === "revealed_unit").length, 2);
    const expired = projectSimStateForSide({ ...next, turn: next.turn + 1 }, "insurgent", rules);
    assert.equal(expired.planets[0]!.environs[0]!.military.filter(m => m.kind === "revealed_unit").length, 0);
    const partial = step(next, { type: "camp.sweep", data: {
      environId: "env_1_b", revealedUnitIds: ["env_1_b1", "env_1_b1"],
    } }, chance);
    assert.equal(partial.events[0]!.data["revealedStrength"], 3);
    assert.equal(partial.state.environs["env_1_b"]!.hasInsurgentCamp, true);
    const passed = step(next, actions.find(a => a.data?.["pass"])!, chance).state;
    assert.equal(passed.activeDecisionOwnerRole, "insurgent");
    assert.equal(passed.activeDecisionKind, "missions.assign");
    assert.equal(passed.environs["env_1_b"]!.hasInsurgentCamp, true);
  });

  it("suspends mission cleanup for rebellion purchases and contested battles", () => {
    const campaign = createTestCampaign();
    const base = makeRules("star_system", "disabled");
    const rules: PublicRules = { ...base, catalog: { ...base.catalog, units: campaign.units,
      systems: campaign.galaxy.systems, missions: campaign.missions } };
    const obs = makeObservedFixture("star_system", "disabled", "insurgent", 1);
    const sim = determinize({ ...obs, phase: "mission", activeTurnRole: "insurgent",
      planets: obs.planets.map(p => ({ ...p, id: "planet_01", controlState: "hegemony_controlled",
        environs: p.environs.map((e, i) => ({ ...e, planetId: "planet_01", id: i ? "env_wild" : "env_urban",
          hasInsurgentCamp: true, missionGroups: i ? [] : [{ id: "reb", role: "insurgent", missionCode: "R",
            memberIds: [], environId: "env_urban", isCamp: false, accumulatedLetters: 1, aborted: false }],
        })),
      })) }, rules, {}, deriveDecisionRng("rebel", 1, 1));
    const chance = EnumeratingChanceSource.withFixedChoices([3, 3, 3]);
    const urban = sim.environs["env_urban"]!;
    const stopped = step<SimState>({ ...sim, activeTurnRole: "hegemony",
      planets: { planet_01: { ...sim.planets["planet_01"]!, controlState: "rebellion", loyalty: 0 } },
      missionDefsByKey: { "hegemony:R": { ...sim.missionDefsByKey!["insurgent:R"]!, minLetters: 2, maxLetters: 2,
        outcomesByLetterCount: { "2": [{ kind: "stop_rebellion" }] } } },
      environs: { ...sim.environs, env_urban: { ...urban, missionGroups: [
        { ...urban.missionGroups[0]!, role: "hegemony", accumulatedLetters: 2 }] } } },
      { type: "missions.bankOrContinue", data: { groupId: "reb", decision: "bank" } }, chance).state;
    assert.equal(stopped.planets["planet_01"]!.loyalty, -2);
    const rebelDef = sim.missionDefsByKey!["insurgent:R"]!;
    for (const loyalty of [0, -2]) {
      const candidate: SimState = { ...sim, planets: { planet_01: { ...sim.planets["planet_01"]!, loyalty } },
        deck: { drawPile: ["hit"], outsideDrawPile: [], discardPileCount: 0, resolvingCount: 0, reservedBonusCount: 0 },
        actionCardLettersById: { hit: { urban: ["R"], wild: [], special: [] } },
        environs: { ...sim.environs, env_urban: { ...urban, missionGroups: [
          { ...urban.missionGroups[0]!, accumulatedLetters: 0 },
        ] } }, missionDefsByKey: { "insurgent:R": { ...rebelDef,
          bonusDrawFormula: { terms: [{ kind: "constant", value: 1 }] } } } };
      for (const action of [{ type: "missions.drawOrStop", data: { decision: "draw" } },
        { type: "missions.bonusOrder", data: { groupIds: ["reb"] } }]) {
        const outcome = step(candidate, action, chance);
        assert.equal(outcome.state.activeDecisionKind === "rebellion.purchase", loyalty === -2);
        assert.equal(outcome.events.some(e => e.kind === "mission.letter_ignored_loyalty"), loyalty === 0);
        if (loyalty === 0 && action.type === "missions.drawOrStop") {
          assert.equal(outcome.state.environs["env_urban"]!.missionGroups[0]!.accumulatedLetters, 0);
        }
      }
    }
    const start = step(sim, { type: "missions.bankOrContinue", data: { groupId: "reb", decision: "bank" } }, chance).state;
    assert.equal(start.activeDecisionKind, "rebellion.purchase");
    assert.deepEqual(start.rebellion?.placements.map(p => p.availableFp), [2, 1]);
    assert.equal(start.environs["env_wild"]!.hasInsurgentCamp, false);
    const actions = (state: SimState) => buildLegalActionSpace(projectSimStateForSide(state, "insurgent", rules), rules).enumerate();
    const invalid = step(start, { type: "rebellion.purchase", data: {
      availableFp: 100, unitTemplateIds: ["u_ins_gar", "u_ins_gar", "u_ins_gar"],
    } }, chance);
    assert.equal(invalid.state, start);
    const surge = step<SimState>({ ...sim, planets: { planet_01: { ...sim.planets["planet_01"]!,
      popularSurgeEnvironId: "env_urban" } } }, { type: "missions.bankOrContinue",
      data: { groupId: "reb", decision: "bank" } }, chance).state;
    assert.deepEqual(surge.rebellion?.placements.map(p => p.availableFp), [4, 1]);
    const overflow = step(surge, { type: "rebellion.purchase", data: {
      unitTemplateIds: Array(4).fill("u_ins_gar"),
    } }, chance).state;
    assert.equal(overflow.withheldRebels?.length, 2);
    const buy = actions(start).find(a => (a.data?.["unitTemplateIds"] as string[]).length === 2)!;
    const second = step(start, buy, chance).state;
    assert.equal(second.environs["env_urban"]!.unitIds.length, start.environs["env_urban"]!.unitIds.length + 2);
    assert.equal(second.rebellion?.placements[0]?.environId, "env_wild");
    const attack = step(second, actions(second).find(a => !(a.data?.["unitTemplateIds"] as string[]).length)!, chance).state;
    assert.equal(attack.activeDecisionKind, "rebellion.attack");
    const skipped = step(attack, actions(attack).find(a => a.data?.["pass"])!, chance);
    assert.equal(skipped.state.rebellion, null);
    assert.ok(!skipped.events.some(e => e.kind === "combat.resolved"));
    const battle = resolveBattle(rules, attack, actions(attack).find(a => a.data?.["attack"] === true)!, chance);
    assert.ok(battle.events.some(e => e.kind === "combat.resolved"));
    assert.equal(battle.state.rebellion, null);
    assert.equal(battle.state.missionDraw, null);
  });

  it("offers affordable rebellion purchases and skip under the projected FP budget", () => {
    const loaded = loadCampaignPackFromDir(path.resolve(process.cwd(), "examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const { host } = createStarSystemSession(loaded.value, "scn_flashpoint", "rebellion-budget");
    const { catalog, observed } = host.getRoleView("insurgent");
    const obs = host.getObservedStateV2("insurgent");
    const env = catalog.systems.flatMap(s => s.planets).flatMap(p => p.environs)
      .find(e => e.environType === "urban")!;
    const rules = { rulesHash: "purchase", ruleset: catalog.ruleset, catalog };
    const kernel = createIntentKernel();
    for (const availableFp of [0, 1, 2]) {
      const context = projectPromptContext("rebellion.purchase", { environId: env.id, availableFp });
      const prompt = { kind: "rebellion.purchase", promptId: "purchase", role: "insurgent", context } as const;
      const actions = buildLegalActionSpace(obs, rules, prompt).enumerate();
      const purchases = actions.map(a => a.data!["unitTemplateIds"] as string[]);
      assert.ok(purchases.some(ids => ids.length === 0));
      assert.equal(purchases.some(ids => ids.length === 1), availableFp > 0);
      assert.equal(purchases.some(ids => ids.length === 2), availableFp === 2);
      for (const action of actions) {
        assert.equal(action.data!["environId"], env.id);
        assert.ok(!("availableFp" in action.data!));
        assert.ok(kernel.validateIntent(observed, prompt, { kind: prompt.kind, payload: action.data! }, catalog).valid);
      }
    }
  });

  it("5069214187: resolves departure detection for interplanetary transports departing an enemy up Level 2 PDB", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 2),
      phase: "movement",
      activeTurnRole: "insurgent",
      eliminatedOperativesByRole: { insurgent: 0, hegemony: 0 },
      planets: [
        {
          id: "planet_1",
          controlState: "hegemony_controlled",
          actualController: "hegemony",
          loyalty: 2,
          coupMarker: false,
          pdbLevel: 2,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_1_a",
              planetId: "planet_1",
              military: [],
              operatives: [
                {
                  id: "op_pilot",
                  role: "insurgent",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: "tr_1",
                  guardedById: null,
                },
              ],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
        {
          id: "planet_2",
          controlState: "insurgent_controlled",
          actualController: "insurgent",
          loyalty: -2,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_2_a",
              planetId: "planet_2",
              military: [],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const opposed = { ...obs, planets: obs.planets.map(p => ({
      ...p, actualController: "hegemony", pdbLevel: 1,
    })) };
    const flight = buildLegalActionSpace(opposed, rules, { kind: "ops.move", context: {} })
      .enumerate().find(a => a.data?.["mode"] === "transport");
    assert.ok(flight);
    const bothLegs = determinize(opposed, rules, {}, deriveDecisionRng("two-legs", 1, 1));
    const optional: PublicRules = { ...rules, ruleset: { ...rules.ruleset, corrections: {
      ...rules.ruleset.corrections, detectionDeclineMode: "optional_decline_clears_on_departure" } } };
    const before = determinize({ ...opposed, planets: opposed.planets.map(p => ({ ...p, environs: p.environs.map(e =>
      ({ ...e, operatives: e.operatives.map(op => ({ ...op, detected: true, ownedPossessionIds: ["private"] })) })) })) },
      optional, {}, deriveDecisionRng("optional", 1, 1));
    const noRoll = EnumeratingChanceSource.withFixedChoices([]);
    const pending = step(before, flight, noRoll).state;
    assert.equal(pending.activeDecisionKind, "base.detect");
    const snapshot = projectSimStateForSide(pending, "hegemony", optional);
    assert.equal(snapshot.transit?.passengers?.[0]?.ownedPossessionIds, null);
    const restored = determinize(snapshot, optional, {}, deriveDecisionRng("optional", 2, 1));
    const responses = buildLegalActionSpace(snapshot, optional).enumerate();
    assert.equal(responses.length, 2);
    const decline = responses.find(a => a.data?.["attempt"] === false)!;
    const arrival = step(restored, decline, noRoll).state;
    assert.equal(arrival.phase, "movement");
    assert.equal(arrival.transit?.detection?.leg, "arrival");
    assert.equal(arrival.transit?.passengers[0]!.detected, false);
    const landed = step(arrival, decline, noRoll).state;
    assert.equal(landed.activeDecisionKind, "ops.move");
    assert.equal(landed.environs["env_2_a"]!.operatives[0]!.detected, false);
    assert.equal(landed.environs["env_1_a"]!.operatives.length, 0);
    const branches = new EnumeratingChanceSource().enumerateBranches(ch =>
      step(restored, responses.find(a => a.data?.["attempt"] === true)!, ch));
    assert.equal(branches.length, 6);
    assert.ok(branches.every(b => b.result.events.some(e => e.kind === "detection.resolved")));

    for (const [departure, outcome, ship] of [[2, "D", "tr_1"], [5, "Dd", null]] as const) {
      const result: ReturnType<typeof step<SimState>> = step(bothLegs, flight, EnumeratingChanceSource.withFixedChoices([departure - 1, 0]));
      assert.deepEqual(result.events.filter(e => e.kind === "detection.resolved").map(e => e.data["outcome"]),
        [outcome, "U"]);
      const pilot = result.state.environs["env_2_a"]!.operatives[0]!;
      assert.equal(pilot.detected, false);
      assert.equal(pilot.transportId, ship);
    }

    const sim = determinize(obs, rules, {}, deriveDecisionRng("dep-transport-det-seed", 1, 1));
    // Evasion 3 on Level 2 PDB -> shifted col 2 ("2"); die 6 (index 5) => "E*" (eliminated on departure!)
    let chanceCalls = 0;
    const elimChance = {
      resolve<T>(node: import("../../engine/rules/forward-model/types.js").ChanceNode<T>): T {
        chanceCalls += 1;
        return node.outcomes[5]!.value;
      },
    };
    const res = step(
      sim,
      {
        type: "ops.move",
        data: {
          mode: "transport",
          originEnvironId: "env_1_a",
          destinationEnvironId: "env_2_a",
          pilotId: "op_pilot",
          passengerIds: ["op_pilot"],
          transportId: "tr_1",
          evasion: 3,
        },
      },
      elimChance,
    );
    assert.equal(chanceCalls, 1, "Departing enemy up Level 2 PDB must consult ChanceSource");
    assert.equal(res.events.some((e) => e.kind === "detection.resolved" && e.data["leg"] === "departure"), true);
    assert.equal(res.state.environs["env_2_a"]!.operatives.length, 0, "Destroyed transport must not land at dstEnv");
    assert.equal(res.state.eliminatedOperativesByRole?.insurgent, 1);
  });

  it("5069214193: applies mission-stack detection contagion when a foot-moving operative joins a detected mission stack", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
      phase: "movement",
      activeTurnRole: "insurgent",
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
                  id: "op_mover",
                  role: "insurgent",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
              ],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
            {
              id: "env_1_b",
              planetId: "planet_1",
              military: [],
              operatives: [
                {
                  id: "op_detected_ally",
                  role: "insurgent",
                  environId: "env_1_b",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: true,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
                {
                  id: "op_mil_stack_ally",
                  role: "insurgent",
                  environId: "env_1_b",
                  lane: "military_stack",
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
              ],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("contagion-seed", 1, 1));
    const res = step(
      sim,
      {
        type: "ops.move",
        data: {
          mode: "foot",
          originEnvironId: "env_1_a",
          destinationEnvironId: "env_1_b",
          passengerIds: ["op_mover"],
        },
      },
      new RngChanceSource(deriveDecisionRng("contagion-seed", 2, 1)),
    );

    const arrived = res.state.environs["env_1_b"]!.operatives.find((o) => o.id === "op_mover");
    assert.ok(arrived !== undefined);
    assert.equal(arrived.detected, true, "Arriving mission_stack operative must inherit detected via contagion");
    const milAlly = res.state.environs["env_1_b"]!.operatives.find((o) => o.id === "op_mil_stack_ally");
    assert.ok(milAlly !== undefined);
    assert.equal(milAlly.detected, false, "military_stack operatives must not be affected by mission-stack contagion");
  });

  it("5069261102 & 5069261105: uses buildDetectionProfile (Level 2 -2 shift => Dd on evasion 3 die 3) and clears damaged transportId on landing", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 2),
      phase: "movement",
      activeTurnRole: "insurgent",
      planets: [
        {
          id: "planet_1",
          controlState: "hegemony_controlled",
          actualController: "hegemony",
          loyalty: 2,
          coupMarker: false,
          pdbLevel: 2,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_1_a",
              planetId: "planet_1",
              military: [],
              operatives: [
                {
                  id: "op_pilot",
                  role: "insurgent",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: "tr_damaged",
                  guardedById: null,
                },
              ],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
        {
          id: "planet_2",
          controlState: "insurgent_controlled",
          actualController: "insurgent",
          loyalty: -2,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_2_a",
              planetId: "planet_2",
              military: [],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const catalogRules: PublicRules = { ...rules, catalog: {
      ...rules.catalog,
      characters: [{ id: "op_pilot", navigation: 4 }] as never,
      transports: [{ id: "tr_damaged", name: "Test", role: "insurgent", maneuver: 4, passengers: 1 }],
    } };
    const levelOne = { ...obs, planets: obs.planets.map(p => ({ ...p, pdbLevel: 1 })) };
    const flight = buildLegalActionSpace(levelOne, catalogRules, { kind: "ops.move", context: {} })
      .enumerate().find(a => a.data?.["mode"] === "transport");
    assert.ok(flight);
    const highEvasion = step(determinize(levelOne, catalogRules, {}, deriveDecisionRng("flight", 1, 1)),
      flight, EnumeratingChanceSource.withFixedChoices([4]));
    const detection = highEvasion.events.find(e => e.kind === "detection.resolved");
    assert.equal(detection?.data["columnKey"], "7-8");
    assert.equal(detection?.data["outcome"], "D");
    assert.equal(highEvasion.state.environs["env_2_a"]!.operatives[0]?.transportId, "tr_damaged");

    const loaded = loadCampaignPackFromDir(path.resolve("examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const equippedRules = { ...catalogRules, catalog: { ...catalogRules.catalog,
      characters: [{ id: "op_pilot", navigation: 2 }] as never, possessions: loaded.value.possessions.possessions } };
    const equipped = { ...obs, planets: obs.planets.map(p => ({ ...p, environs: p.environs.map(e => ({
      ...e, operatives: e.operatives.map(op => ({ ...op, detected: true,
        ownedPossessionIds: ["sensor_scanner"], possessionCount: 1 })),
    })) })) };
    const masked = buildLegalActionSpace(equipped, equippedRules, { kind: "ops.move", context: {} })
      .enumerate().find(a => a.data?.["declaredItemIds"]);
    assert.ok(masked);
    for (const optionalDetection of [true, false]) {
      const shifted = determinize({ ...equipped, planets: equipped.planets.map(p => ({ ...p, pdbLevel: 0 })) },
        { ...equippedRules, ruleset: { ...equippedRules.ruleset, corrections: {
          ...equippedRules.ruleset.corrections, scannerVsLevel0Mode: "shift_right_2" } } }, {}, deriveDecisionRng("shift", 1, 1));
      const fixed = EnumeratingChanceSource.withFixedChoices([4]);
      const transit: ReturnType<typeof step<SimState>> = step<SimState>({ ...shifted, optionalDetection }, masked, fixed);
      const check = optionalDetection ? step(transit.state, { type: "base.detect", data: { attempt: true } }, fixed) : transit;
      assert.equal(check.events.find(e => e.kind === "detection.resolved")?.data["die"], 5);
      const before = determinize(equipped, equippedRules, {}, deriveDecisionRng("scanner", 1, 1));
      const roll = EnumeratingChanceSource.withFixedChoices([4]);
      const moved: ReturnType<typeof step<SimState>> = step<SimState>({ ...before, optionalDetection }, masked, roll);
      const resolved = optionalDetection ? step(moved.state, { type: "base.detect", data: { attempt: true } }, roll) : moved;
      assert.equal(resolved.events.find(e => e.kind === "detection.resolved")?.data["outcome"], "D");
      assert.equal(resolved.state.environs["env_2_a"]!.operatives[0]?.transportId, "tr_damaged");
    }
    const reacting = determinize(equipped, equippedRules, {}, deriveDecisionRng("reaction-flight", 1, 1));
    const flightResult = step<SimState>({ ...reacting, phase: "reaction", activeTurnRole: "hegemony",
      reactionContext: { eligibleDestinationIds: ["env_1_b"], usedMoverIds: [] },
      environs: { ...reacting.environs, env_1_b: { ...reacting.environs["env_1_a"]!, id: "env_1_b", operatives: [] } },
    }, { type: "reaction.move", data: { operativeId: "op_pilot", transportId: "tr_damaged",
      destinationEnvironId: "env_1_b" } }, EnumeratingChanceSource.withFixedChoices([2]));
    assert.ok(flightResult.events.some(e => e.kind === "detection.resolved"));
    const sim = determinize(obs, rules, {}, deriveDecisionRng("lvl2-dd-seed", 1, 1));
    // Evasion 3 on Level 2 PDB shifts col 3 ("3") by -2 => col 1 ("1"), where die 3 (index 2) is "Dd" (NOT "D*")!
    const res = step(
      sim,
      {
        type: "ops.move",
        data: {
          mode: "transport",
          originEnvironId: "env_1_a",
          destinationEnvironId: "env_2_a",
          pilotId: "op_pilot",
          passengerIds: ["op_pilot"],
          transportId: "tr_damaged",
          evasion: 3,
        },
      },
      EnumeratingChanceSource.withFixedChoices([2]),
    );
    const detEvt = res.events.find((e) => e.kind === "detection.resolved");
    assert.ok(detEvt !== undefined);
    assert.equal(detEvt.data["columnKey"], "1", "Level 2 PDB must shift evasion 3 by -2 to column '1'");
    assert.equal(detEvt.data["outcome"], "Dd", "Column '1' die 3 must yield Dd (not D)");

    const landed = res.state.environs["env_2_a"]!.operatives.find((o) => o.id === "op_pilot");
    assert.ok(landed !== undefined, "Pilot survives single Dd and lands at dstEnv");
    assert.equal(landed.detected, true);
    assert.equal(landed.transportId, null, "Damaged transport must be cleared from surviving pilot on landing");
  });

  it("5069319746: enumerates operative foot and transport moves in prompt-bound ops.move when no mobile military units exist", () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const { host } = createStarSystemSession(campaign, "scn_flashpoint", "op-move-enum-seed");
    const roleView = host.getRoleView("insurgent");
    const rules: PublicRules = {
      rulesHash: "op_move_enum",
      ruleset: roleView.catalog.ruleset,
      catalog: roleView.catalog,
    };

    const baseObs = host.getObservedStateV2("insurgent");
    const p0 = baseObs.planets[0]!;
    assert.ok(p0.environs.length >= 2);
    const envA = p0.environs[0]!;
    const envB = p0.environs[1]!;

    const insChars = roleView.catalog.characters.filter((c) => c.role === "insurgent");
    const opPilot = insChars.find((c) => c.navigation >= 1) ?? insChars[1]!;
    const opFootId = insChars.find(c => c.id !== opPilot.id)!.id;
    const transportId = roleView.catalog.transports[0]!.id;

    // Board with ZERO mobile military units, only 2 Insurgent operatives in envA
    const opsOnlyObs: ObservedStateV2 = {
      ...baseObs,
      phase: "movement",
      activeTurnRole: "insurgent",
      planets: baseObs.planets.map((p, pi) => ({
        ...p,
        environs: p.environs.map((e, ei) => ({
          ...e,
          military: [],
          operatives:
            pi === 0 && ei === 0
              ? [
                  {
                    id: opFootId,
                    role: "insurgent",
                    environId: envA.id,
                    lane: "mission_stack",
                    wounds: 0,
                    detected: false,
                    actedThisTurn: false,
                    disabledThisPhase: false,
                    ownedPossessionIds: [],
                    possessionCount: 0,
                    transportId: null,
                    guardedById: null,
                  },
                  {
                    id: opPilot.id,
                    role: "insurgent",
                    environId: envA.id,
                    lane: "mission_stack",
                    wounds: 0,
                    detected: false,
                    actedThisTurn: false,
                    disabledThisPhase: false,
                    ownedPossessionIds: [],
                    possessionCount: 0,
                    transportId,
                    guardedById: null,
                  },
                ]
              : [],
        })),
      })),
    };

    const space = buildLegalActionSpace(opsOnlyObs, rules, { kind: "ops.move", context: {} });
    const actions = space.enumerate();
    const footMove = actions.find(
      (a) =>
        a.type === "ops.move" &&
        a.data?.["mode"] === "foot" &&
        a.data?.["destinationEnvironId"] === envB.id,
    );
    const transportMove = actions.find(
      (a) =>
        a.type === "ops.move" &&
        a.data?.["mode"] === "transport" &&
        a.data?.["transportId"] === transportId,
    );
    assert.ok(footMove !== undefined, "Expected prompt-bound foot move for operative without military units");
    assert.ok(transportMove !== undefined, "Expected prompt-bound transport move for operative with transport");

    const party = actions.find(a => a.data?.["mode"] === "transport" &&
      a.data["destinationEnvironId"] === baseObs.planets[1]!.environs[0]!.id &&
      (a.data["passengerIds"] as string[]).length === 2);
    assert.ok(party);
    assert.deepEqual(party.data?.["passengerIds"], [opPilot.id, opFootId]);
    assert.ok(buildLegalActionSpace(opsOnlyObs, rules).contains(party));
    const limited = { ...rules, catalog: { ...rules.catalog,
      transports: rules.catalog.transports.map(t => ({ ...t, passengers: 1 })) } };
    assert.ok(!buildLegalActionSpace(opsOnlyObs, limited).contains(party));
    assert.ok(!buildLegalActionSpace({ ...opsOnlyObs, movedOperativeIds: [opFootId] }, rules).contains(party));

    // Validate both against authoritative IntentKernel
    const intentKernel = createIntentKernel();
    const compatObserved = {
      ...roleView.observed,
      planets: opsOnlyObs.planets.map((p) => ({
        ...p,
        environs: p.environs.map((e) => ({
          ...e,
          military: [],
        })),
      })),
    } as typeof roleView.observed;
    const prompt = { promptId: "p_op_move", role: "insurgent" as const, kind: "ops.move" as const, context: {} };
    for (const act of [footMove, transportMove, party]) {
      const v = intentKernel.validateIntent(
        compatObserved,
        prompt,
        { kind: "ops.move", payload: act.data ?? {} },
        roleView.catalog,
      );
      assert.equal(v.valid, true, `IntentKernel rejected ${JSON.stringify(act.data)}: ${v.valid ? "ok" : v.reason}`);
    }
  });

  it("enumerates matching owned event and mission counters through the live item validator", () => {
    const loaded = loadCampaignPackFromDir(path.resolve(process.cwd(), "examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const { host } = createStarSystemSession(loaded.value, "scn_flashpoint", "item-options");
    const { observed, catalog } = host.getRoleView("insurgent");
    const base = host.getObservedStateV2("insurgent");
    const item = { ...catalog.possessions[0]!, id: "counter", modes: [
      { id: "shield", label: "Shield", trigger: "on_action_card_drawn", durability: { kind: "permanent" },
        effects: [{ kind: "ignore_event", eventTags: ["storm"], uses: "first" }] },
      { id: "block", label: "Block", trigger: "on_opponent_mission_success", durability: { kind: "permanent" },
        effects: [{ kind: "negate_mission", codes: ["D"], scope: "same_environ" }] },
    ] } as const;
    const rules: PublicRules = { rulesHash: "items", ruleset: catalog.ruleset,
      catalog: { ...catalog, possessions: [item] } };
    const environId = base.planets[0]!.environs[0]!.id;
    const obs: ObservedStateV2 = { ...base, planets: base.planets.map(p => ({
      ...p, environs: p.environs.map(e => ({ ...e, operatives: e.id === environId ? [{
        id: "owner", role: "insurgent", environId, lane: "mission_stack", wounds: 0, detected: false,
        actedThisTurn: false, disabledThisPhase: false, ownedPossessionIds: ["counter"],
        possessionCount: 1, transportId: null, guardedById: null,
      }] : [] })),
    })) };
    const view = { ...observed, planets: obs.planets } as typeof observed;
    for (const [modeId, context] of [
      ["shield", { environId, trigger: "on_action_card_drawn", eventTags: ["storm"] }],
      ["block", { environId, trigger: "on_opponent_mission_success", missionCode: "D" }],
      [null, { environId, trigger: "on_action_card_drawn", eventTags: ["other"] }],
    ] as const) {
      const prompt = { promptId: "items", kind: "item.respond", role: "insurgent", context } as const;
      const actions = buildLegalActionSpace(obs, rules, prompt).enumerate();
      assert.deepEqual(actions.filter(a => !a.data?.["pass"]).map(a => a.data),
        modeId ? [{ possessionId: "counter", modeId }] : []);
      for (const action of actions) {
        assert.ok(createIntentKernel().validateIntent(view, prompt,
          { kind: prompt.kind, payload: action.data! }, rules.catalog).valid);
      }
    }
  });

  it("5069319753: preserves passive passengers' actedThisTurn on transport and military-escort moves so wounded passengers heal at turn_end_heal", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
      phase: "movement",
      activeTurnRole: "insurgent",
      planets: [
        {
          id: "planet_1",
          controlState: "insurgent_controlled",
          actualController: "insurgent",
          loyalty: -2,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_1_a",
              planetId: "planet_1",
              military: [
                {
                  kind: "revealed_unit",
                  unitId: "u_esc_1",
                  templateId: "tpl_ins_militia",
                  role: "insurgent",
                  environCombat: 2,
                  mobile: true,
                },
              ],
              operatives: [
                {
                  id: "op_pilot",
                  role: "insurgent",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 1,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: "tr_1",
                  guardedById: null,
                },
                {
                  id: "op_passenger",
                  role: "insurgent",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 2,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
                {
                  id: "op_escorted",
                  role: "insurgent",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 2,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
              ],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
            {
              id: "env_1_b",
              planetId: "planet_1",
              military: [],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const rng = deriveDecisionRng("passive-heal-seed", 1, 1);
    const chance = new RngChanceSource(deriveDecisionRng("passive-heal-seed", 2, 1));
    let sim = determinize(obs, rules, {}, rng);

    // 1. Transport move: pilot acts, passive passenger preserves actedThisTurn: false
    sim = step(
      sim,
      {
        type: "ops.move",
        data: {
          mode: "transport",
          originEnvironId: "env_1_a",
          destinationEnvironId: "env_1_b",
          transportId: "tr_1",
          pilotId: "op_pilot",
          passengerIds: ["op_pilot", "op_passenger"],
        },
      },
      chance,
    ).state;
    assert.equal(sim.environs["env_1_b"]!.operatives.find((o) => o.id === "op_pilot")!.actedThisTurn, true);
    assert.equal(sim.environs["env_1_b"]!.operatives.find((o) => o.id === "op_passenger")!.actedThisTurn, false);

    const escortSpace = buildLegalActionSpace(projectSimStateForSide(sim, "insurgent", rules), rules,
      { kind: "ops.move", context: {} });
    assert.ok(escortSpace.enumerate().some(a => a.data?.["mode"] === "military_escort" &&
      JSON.stringify(a.data["cohortIds"]) === JSON.stringify(["u_esc_1", "op_escorted"])));
    // 2. Military-escort move: escorted operative preserves actedThisTurn: false
    sim = step(
      sim,
      {
        type: "ops.move",
        data: {
          mode: "military_escort",
          originEnvironId: "env_1_a",
          destinationEnvironId: "env_1_b",
          escortUnitIds: ["u_esc_1"],
          cohortIds: ["u_esc_1", "op_escorted"],
        },
      },
      chance,
    ).state;
    assert.equal(sim.environs["env_1_b"]!.operatives.find((o) => o.id === "op_escorted")!.lane, "military_stack");
    assert.equal(sim.environs["env_1_b"]!.operatives.find((o) => o.id === "op_escorted")!.actedThisTurn, false);

    const own = projectSimStateForSide(sim, "insurgent", rules);
    assert.deepEqual(own.movedOperativeIds, ["op_pilot", "op_passenger", "op_escorted"]);
    assert.deepEqual(projectSimStateForSide(sim, "hegemony", rules).movedOperativeIds, []);
    assert.deepEqual(determinize(own, rules, {}, deriveDecisionRng("moved", 1, 1)).movedOperativeIds, own.movedOperativeIds);
    for (const space of [buildLegalActionSpace(own, rules), buildLegalActionSpace(own, rules,
      { kind: "ops.move", context: {} })]) {
      assert.ok(!space.enumerate().some(a => a.data?.["passengerIds"]));
    }

    // 3. Advance through turn_end_heal -> both passive passengers heal to 0 wounds, active pilot stays wounded!
    while (sim.phase !== "turn_end_heal") {
      sim = step(sim, { type: "advance_phase" }, chance).state;
    }
    sim = step(sim, { type: "advance_phase" }, chance).state;
    assert.equal(sim.environs["env_1_b"]!.operatives.find((o) => o.id === "op_passenger")!.wounds, 0);
    assert.equal(sim.environs["env_1_b"]!.operatives.find((o) => o.id === "op_escorted")!.wounds, 0);
    assert.equal(sim.environs["env_1_b"]!.operatives.find((o) => o.id === "op_pilot")!.wounds, 1);
  });

  it("5069319760: resolves squad combat when one side's army is eliminated and moves surviving exposed military_stack operatives to mission_stack", () => {
    const baseRules = makeRules("star_system", "disabled");
    const rules: PublicRules = {
      ...baseRules,
      catalog: {
        ...baseRules.catalog,
        characters: [
          { id: "op_heg_leader", name: "Heg Leader", role: "hegemony", combat: 3, endurance: 5, intelligence: 2, leadership: 0 },
        ] as never,
      },
    };
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
      phase: "military_combat",
      activeTurnRole: "insurgent",
      planets: [
        {
          id: "planet_1",
          controlState: "hegemony_controlled",
          actualController: "neither",
          loyalty: 0,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_1_a",
              planetId: "planet_1",
              military: [
                {
                  kind: "revealed_unit",
                  unitId: "u_ins_str3",
                  templateId: "tpl_ins_heavy",
                  role: "insurgent",
                  environCombat: 3,
                  mobile: true,
                },
                {
                  kind: "revealed_unit",
                  unitId: "u_heg_str3",
                  templateId: "tpl_heg_heavy",
                  role: "hegemony",
                  environCombat: 3,
                  mobile: true,
                },
              ],
              operatives: [
                {
                  id: "op_heg_leader",
                  role: "hegemony",
                  environId: "env_1_a",
                  lane: "military_stack",
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: null,
                  possessionCount: null,
                  transportId: null,
                  guardedById: null,
                },
              ],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("squad-combat-seed", 1, 1));
    // Roll 1 (military combat, 1-1 die 6 index 5 => "0/3"): Hegemony str-3 unit eliminated, Insurgent str-3 survives.
    let rolls = 0;
    const twoRollChance = {
      resolve<T>(node: import("../../engine/rules/forward-model/types.js").ChanceNode<T>): T {
        rolls += 1;
        return rolls === 1 ? node.outcomes[5]!.value : node.outcomes[0]!.value;
      },
    };
    const res = resolveBattle(rules,
      sim,
      { type: "combat.declare", data: { environId: "env_1_a", attack: true } },
      twoRollChance,
    );

    assert.equal(rolls, 1);
    assert.equal(res.state.activeDecisionKind, "opcombat.engage");
    assert.equal(res.state.operativeCombatContext?.["source"], "squad");
    const engaged = step(res.state, { type: "opcombat.engage", data: { mode: "firefight", objective: "kill" } }, twoRollChance);
    assert.equal(engaged.state.activeDecisionKind, "opcombat.posture");
    assert.equal(engaged.state.environs["env_1_a"]!.operatives[0]!.lane, "military_stack");
    const finished = step(engaged.state, { type: "opcombat.posture", data: { breakOff: "all" } }, twoRollChance);
    assert.equal(finished.state.hasActiveDecision, false);
    assert.equal(finished.state.environs["env_1_a"]!.operatives[0]!.lane, "mission_stack");
  });

  it("projects only eligible, nonnegative integer strengths", () => {
    const values = { a: 3, b: -1, c: 1.5, d: Infinity, e: {}, hidden: 2 };
    for (const key of ["eligibleUnitStrengths", "unitStrengthById"]) {
      const projected = projectPromptContext("loss.allocateTransit", {
        eligibleUnitIds: ["a", "b", "c", "d", "e"], [key]: values,
      });
      assert.deepEqual(projected[key], { a: 3 });
    }
  });

  it("removes military overflow before reaction and preserves the opposing stack", () => {
    const rules = makeRules("star_system", "disabled");
    const obs = makeObservedFixture("star_system", "disabled", "insurgent", 1);
    const sim = determinize({ ...obs, activeTurnRole: "insurgent", phase: "movement" },
      rules, {}, deriveDecisionRng("overflow", 1, 1));
    const dst = sim.environs["env_1_b"]!;
    const weak = { ...sim.units["u_insurgent_1"]!, id: "weak", environId: dst.id, environCombat: 1 };
    const enemy = { ...weak, id: "enemy", role: "hegemony" as const };
    const chance = EnumeratingChanceSource.withFixedChoices([]);
    const moved = step<typeof sim>({ ...sim, units: { ...sim.units, weak, enemy },
      environs: { ...sim.environs, [dst.id]: { ...dst, size: 1, unitIds: ["weak", "enemy"] } } },
      { type: "ops.move", data: { unitId: "u_insurgent_1", toEnvironId: dst.id } }, chance);
    assert.equal(moved.state.environs[dst.id]!.unitIds.length, 3);
    const pending = step(moved.state, { type: "ops.move", data: { done: true } }, chance);
    assert.equal(pending.state.activeDecisionKind, "stack.overflow");
    assert.equal(pending.state.phase, "movement");
    assert.equal(pending.state.environs[dst.id]!.unitIds.length, 3);
    const choices = buildLegalActionSpace(projectSimStateForSide(pending.state, "insurgent", rules), rules).enumerate();
    assert.equal(choices.length, 2);
    const remove = (id: string) => step(pending.state, choices.find(a =>
      (a.data?.["unitIds"] as string[]).includes(id))!, chance);
    assert.deepEqual(remove("u_insurgent_1").state.environs[dst.id]!.unitIds, ["weak", "enemy"]);
    const done = remove("weak");
    assert.equal(done.state.phase, "reaction");
    assert.deepEqual(done.state.environs[dst.id]!.unitIds, ["enemy", "u_insurgent_1"]);
    assert.equal(done.state.units["weak"], undefined);
    assert.equal(done.state.activeDecisionKind, "reaction.move");
    assert.equal(done.state.activeDecisionOwnerRole, "hegemony");
    const view = projectSimStateForSide(done.state, "hegemony", rules);
    assert.ok(!buildLegalActionSpace(view, rules).enumerate().some(a =>
      a.type === "reaction.move" && a.data?.["destinationEnvironId"] === dst.id));
  });

  it("offers and applies unused same-planet reactions", () => {
    const rules = makeRules("star_system", "disabled");
    const obs = makeObservedFixture("star_system", "disabled", "hegemony", 2);
    const moves = (usedMoverIds: string[]) => buildLegalActionSpace(obs, rules, {
      kind: "reaction.move", context: { eligibleDestinationIds: ["env_1_b"], usedMoverIds },
    }).enumerate();
    const action = moves([]).find(a => a.data?.["unitId"]);
    assert.deepEqual(action?.data, { unitId: "u_hegemony_1", destinationEnvironId: "env_1_b" });
    assert.equal(moves(["u_hegemony_1"]).length, 1);
    const sim = determinize({ ...obs, phase: "reaction", hasActiveDecision: true,
      activeDecisionKind: "reaction.move", reactionContext: {
        eligibleDestinationIds: ["env_1_b", "env_2_b"], usedMoverIds: [],
      } }, rules, {}, deriveDecisionRng("reaction", 1, 1));
    const dst = sim.environs["env_1_b"]!;
    const invader = { ...sim.units["u_hegemony_1"]!, id: "invader", role: "insurgent" as const, environId: dst.id };
    const ended = step<SimState>({ ...sim, phase: "movement", activeTurnRole: "insurgent",
      activeDecisionKind: "ops.move", reactionContext: null, units: { ...sim.units, invader },
      environs: { ...sim.environs, [dst.id]: { ...dst, unitIds: ["invader"] } } },
      { type: "ops.move", data: { done: true } }, EnumeratingChanceSource.withFixedChoices([])).state;
    assert.ok(buildLegalActionSpace(projectSimStateForSide(ended, "hegemony", rules), rules)
      .enumerate().some(a => a.data?.["unitId"] === "u_hegemony_1" && a.data["destinationEnvironId"] === dst.id));
    const src = sim.environs["env_1_a"]!;
    const escorted = step<SimState>({ ...sim, environs: { ...sim.environs, [src.id]: { ...src, operatives: [{
      id: "leader", role: "hegemony", environId: src.id, lane: "military_stack", wounds: 0,
      disabledThisPhase: false, actedThisTurn: false, detected: false, transportId: null, guardedById: null,
      ownedPossessionIds: [], possessionCount: 0,
    }] } } }, { ...action!, data: { ...action!.data, operativeId: "leader" } }, EnumeratingChanceSource.withFixedChoices([])).state;
    assert.equal(escorted.environs[src.id]!.operatives.length, 0);
    assert.equal(escorted.environs[dst.id]!.operatives[0]?.environId, dst.id);
    assert.deepEqual(escorted.reactionContext?.["usedMoverIds"], ["u_hegemony_1", "leader"]);
    const first = step(sim, action!, EnumeratingChanceSource.withFixedChoices([])).state;
    const view = projectSimStateForSide(first, "hegemony", rules);
    assert.deepEqual(view.reactionContext, { eligibleDestinationIds: ["env_2_b"], usedMoverIds: ["u_hegemony_1"] });
    assert.equal(projectSimStateForSide(first, "insurgent", rules).reactionContext, null);
    const second = buildLegalActionSpace(view, rules).enumerate().find(a => a.data?.["unitId"]);
    assert.equal(second?.data?.["unitId"], "u_hegemony_2");
    assert.equal(step(first, second!, EnumeratingChanceSource.withFixedChoices([])).state.reactionContext, null);
    assert.equal(step(sim, action!, EnumeratingChanceSource.withFixedChoices([]))
      .state.units["u_hegemony_1"]?.environId, "env_1_b");
  });

  it("respects the Galactic exposed HQ defeat switch", () => {
    const rules = makeRules("galactic", "relocatable_extension");
    const obs = makeObservedFixture("galactic", "relocatable_extension", "hegemony", 1);
    const run = (disabled: boolean, graduated = false) => {
      const sim = determinize({ ...obs, turn: 3, turnSlot: 2, phase: "mid_turn_checkpoint" },
        { ...rules, ruleset: { ...rules.ruleset, variantFlags: {
          ...rules.ruleset.variantFlags, disableExposedHqInstantDefeat: disabled, graduatedEndgameWithoutInstantVictory: graduated,
        } } }, { hqRevealed: true }, deriveDecisionRng("exposed", 1, 1));
      return step(sim, { type: "advance_phase" }, new RngChanceSource(deriveDecisionRng("exposed", 2, 1)));
    };
    assert.equal(run(false).outcome?.reason, "instant_exposed_hq_zero_planets");
    assert.equal(run(true).terminal, false);
    assert.equal(run(false, true).terminal, false);
  });

  it("5069363191: preserves in_transit unit strengths when enumerating loss.allocateTransit and passes validateRoleSelection()", () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const { host } = createStarSystemSession(campaign, "scn_flashpoint", "transit-loss-seed");
    const roleView = host.getRoleView("insurgent");
    const rules: PublicRules = {
      rulesHash: "transit_loss_test",
      ruleset: roleView.catalog.ruleset,
      catalog: roleView.catalog,
    };

    const str2Template = campaign.units.find((u) => u.environCombat >= 2);
    assert.ok(str2Template !== undefined, "Expected a strength >= 2 unit template in minimal-sandbox");
    const unitStrength = str2Template.environCombat;

    // Build an observation where u_transit is in_transit (NOT present in any environ's military list)
    const obsV2 = host.getObservedStateV2("insurgent");
    const space = buildLegalActionSpace(obsV2, rules, {
      kind: "loss.allocateTransit",
      context: projectPromptContext("loss.allocateTransit", {
        context: "defense_fire",
        lossCeiling: unitStrength,
        maxFeasibleRemoval: unitStrength,
        eligibleUnitIds: ["u_transit_1"],
        eligibleUnitStrengths: { u_transit_1: unitStrength },
      }),
    });
    const actions = space.enumerate();
    assert.equal(actions.length, 1);
    assert.deepEqual(actions[0]!.data, { unitIds: ["u_transit_1"] });

    // Verify validateRoleSelection() accepts the enumerated unitIds against an authoritative in_transit unit
    const rawState = host.getStateSnapshot();
    const stateWithTransit = {
      ...rawState,
      board: {
        ...rawState.board!,
        units: {
          ...rawState.board!.units,
          u_transit_1: {
            id: "u_transit_1",
            templateId: str2Template.id,
            role: "insurgent" as const,
            status: "in_transit" as const,
            environId: null,
            originEnvironId: null,
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: true,
          },
        },
      },
    };
    const check = validateRoleSelection(
      stateWithTransit,
      campaign,
      "defense_fire",
      ["u_transit_1"],
      unitStrength,
      unitStrength,
      actions[0]!.data!["unitIds"] as readonly string[],
    );
    assert.equal(check.valid, true, `validateRoleSelection rejected enumerated transit loss: ${JSON.stringify(check)}`);
  });

  it("5069363202: ops.begin_movement stays in movement phase and keeps movement actions available", () => {
    const rules = makeRules("star_system", "disabled");
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "insurgent", 1),
      phase: "movement",
      activeTurnRole: "insurgent",
      hasActiveDecision: true,
      activeDecisionKind: "ops.begin_movement",
      activeDecisionOrdinal: 1,
    };
    const heg = makeObservedFixture("star_system", "disabled", "hegemony", 1);
    const repairView: ObservedStateV2 = { ...heg, phase: "movement", activeTurnRole: "hegemony", turn: 2,
      hasActiveDecision: true, activeDecisionKind: "ops.begin_movement", planets: heg.planets.map(p => ({
        ...p, controlState: "hegemony_controlled", pdbStatus: "down", environs: p.environs.map(e => ({
          ...e, military: e.military.filter(m => m.role === "hegemony") })) })) };
    const repair = { type: "ops.begin_movement", data: { repairBaseId: "planet_1" } };
    assert.ok(buildLegalActionSpace(repairView, rules).contains(repair));
    assert.ok(!buildLegalActionSpace({ ...repairView, turn: 1 }, rules).contains(repair));
    const restored = step(determinize(repairView, rules, {}, deriveDecisionRng("repair", 1, 1)),
      repair, EnumeratingChanceSource.withFixedChoices([])).state;
    assert.equal(restored.planets["planet_1"]!.pdbStatus, "up");
    assert.equal(restored.activeDecisionKind, "ops.move");
    const sim = determinize(obs, rules, {}, deriveDecisionRng("begin-move-seed", 1, 1));
    const res = step(
      sim,
      { type: "ops.begin_movement", data: { pass: true } },
      new RngChanceSource(deriveDecisionRng("begin-move-seed", 2, 1)),
    );
    assert.equal(res.state.phase, "movement", "ops.begin_movement must stay in movement (not advance to reaction)");
    assert.equal(res.state.activeDecisionKind, "ops.move");
    assert.equal(res.events.some((e) => e.kind === "movement.begun"), true);

    const postObs = projectSimStateForSide(res.state, "insurgent", rules);
    const moveSpace = buildLegalActionSpace(postObs, rules, { kind: "ops.move", context: {} });
    assert.equal(
      moveSpace.enumerate().some((a) => a.type === "ops.move" && a.data?.["pass"] !== true),
      true,
      "Movement actions must remain available after ops.begin_movement",
    );
  });

  it("5069363208: computes ordinary search hiding value from operative intelligence + environ.size - hiderCount (matching buildSearchProfile)", () => {
    const baseRules = makeRules("star_system", "disabled");
    const rules: PublicRules = {
      ...baseRules,
      catalog: {
        ...baseRules.catalog,
        systems: [
          {
            id: "sys_1",
            name: "Sys 1",
            planets: [
              {
                id: "planet_1",
                name: "Planet 1",
                environs: [
                  {
                    id: "env_1_a",
                    name: "Size 2 Env",
                    environType: "urban",
                    actionSection: "urban",
                    size: 2,
                    hidingCapacity: 2,
                    searchModifier: 0,
                  },
                ],
              },
            ],
          },
        ] as never,
        characters: [
          { id: "op_hider", name: "Mastermind", role: "insurgent", combat: 2, endurance: 3, intelligence: 6 },
          { id: "op_searcher", name: "Scout", role: "hegemony", combat: 2, endurance: 3, intelligence: 4 },
        ] as never,
      },
    };
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "hegemony", 1),
      phase: "search",
      activeTurnRole: "insurgent",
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
                  id: "op_searcher",
                  role: "hegemony",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
                {
                  id: "op_hider",
                  role: "insurgent",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: true,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: null,
                  possessionCount: null,
                  transportId: null,
                  guardedById: null,
                },
              ],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("intel-hiding-seed", 1, 1));
    // Search value = 4, Hiding value = max(6) + size(2) - count(1) = 7 (row "6-7", col "4-6" => threshold 1).
    // Die 2 (index 1) MUST FAIL (found: false)!
    const res = searchWithoutItems(
      sim,
      { type: "search.declare", data: { environId: "env_1_a", searchType: "operative", searcherIds: ["op_searcher"] } },
      EnumeratingChanceSource.withFixedChoices([1]),
    );
    const evt = res.events.find((e) => e.kind === "search.resolved");
    assert.ok(evt !== undefined);
    assert.equal(evt.data["searchValue"], 4);
    assert.equal(evt.data["hidingValue"], 7, "Hiding value must be max(6) + size(2) - count(1) = 7");
    assert.equal(evt.data["found"], false, "Die 2 against threshold 1 (SV 4, HV 7) must fail");
  });

  it("5069412719: matches mission progress strictly against drawn card section letters and applies configured mission outcomes", () => {
    const baseRules = makeRules("star_system", "disabled");
    const rules: PublicRules = {
      ...baseRules,
      catalog: {
        ...baseRules.catalog,
        actionCards: [
          {
            id: "card_miss",
            urban: { letters: ["R"], event: { id: "e1", tags: [], targetScope: "environ", effects: [] } },
            special: { letters: [], event: { id: "e2", tags: [], targetScope: "environ", effects: [] } },
            wild: { letters: [], event: { id: "e3", tags: [], targetScope: "environ", effects: [] } },
          },
          {
            id: "card_hit",
            urban: { letters: ["D"], event: { id: "e4", tags: [], targetScope: "environ", effects: [] } },
            special: { letters: [], event: { id: "e5", tags: [], targetScope: "environ", effects: [] } },
            wild: { letters: [], event: { id: "e6", tags: [], targetScope: "environ", effects: [] } },
          },
        ] as never,
        missions: [
          {
            id: "mis_ins_d",
            code: "D",
            role: "insurgent",
            name: "Diplomacy",
            allowedForCamp: false,
            minLetters: 2,
            maxLetters: 2,
            multiLetterBehavior: "immediate_single",
            assignPrerequisites: [],
            bonusDrawFormula: { kind: "none" },
            outcomesByLetterCount: {
              "2": [{ kind: "shift_loyalty", allowTriggerRebellion: false, delta: 1, direction: "toward_actor" }],
            },
            availableTiers: ["star_system"],
          },
        ] as never,
      },
    };

    const baseObs = makeObservedFixture("star_system", "disabled", "insurgent", 1);
    const envId = baseObs.planets[0]!.environs[0]!.id;
    const obs: ObservedStateV2 = {
      ...baseObs,
      phase: "mission",
      missionDraw: { environId: envId, drawCount: 0, drawLimit: 2 },
      activeTurnRole: "insurgent",
      deckSummary: {
        drawPileCount: 2,
        discardPileCount: 0,
        resolvingCount: 0,
        reservedBonusCount: 0,
      },
      planets: [
        {
          ...baseObs.planets[0]!,
          loyalty: 1,
          environs: [
            {
              ...baseObs.planets[0]!.environs[0]!,
              missionGroups: [
                {
                  id: "grp_d",
                  role: "insurgent",
                  environId: envId,
                  missionCode: "D",
                  memberIds: ["op_ins_1"],
                  isCamp: false,
                  accumulatedLetters: 1,
                  aborted: false,
                },
              ],
            },
          ],
        },
      ],
    };

    const sim = determinize(
      obs,
      rules,
      { actionDeckOrder: ["card_miss", "card_hit"] },
      deriveDecisionRng("mission-letter-seed", 1, 1),
    );
    const chance = new RngChanceSource(deriveDecisionRng("mission-letter-seed", 2, 1));

    const multiRules: PublicRules = { ...rules, catalog: { ...rules.catalog,
      missions: [{ ...rules.catalog.missions[0]!, minLetters: 1, multiLetterBehavior: "bank_or_continue",
        outcomesByLetterCount: {
          "1": [{ kind: "shift_loyalty", allowTriggerRebellion: false, direction: "toward_actor", delta: 1 }],
          "2": [{ kind: "shift_loyalty", allowTriggerRebellion: false, direction: "toward_actor", delta: 2 }],
        } }],
    } };
    const fresh = determinize({ ...obs, planets: obs.planets.map(p => ({ ...p, loyalty: 0,
      environs: p.environs.map(e => ({ ...e, missionGroups: e.missionGroups.map(g =>
        ({ ...g, accumulatedLetters: 0 })) })),
    })) }, multiRules, { actionDeckOrder: ["card_hit", "card_hit"] }, deriveDecisionRng("bank", 1, 1));
    const draw = { type: "missions.drawOrStop", data: { decision: "draw" } };
    const first = step(fresh, draw, chance).state;
    assert.equal(first.planets["planet_1"]!.loyalty, 0);
    assert.equal(first.environs[envId]!.missionGroups[0]!.accumulatedLetters, 1);
    const choices = buildLegalActionSpace(projectSimStateForSide(first, "insurgent", multiRules), multiRules).enumerate();
    assert.ok(choices.every(a => a.type === "missions.bankOrContinue"));
    const bank = step(first, choices.find(a => a.data?.["decision"] === "bank")!, chance).state;
    assert.equal(bank.planets["planet_1"]!.loyalty, -1);
    assert.equal(bank.environs[envId]!.missionGroups.length, 0);
    assert.equal(bank.deck?.drawPile.length, 2);
    assert.equal(bank.phase, "turn_end_heal");
    const more = step(first, choices.find(a => a.data?.["decision"] === "continue")!, chance).state;
    assert.deepEqual(more.deck, first.deck);
    const stopped = step(more, { type: "missions.drawOrStop", data: { decision: "stop" } }, chance);
    assert.equal(stopped.state.planets["planet_1"]!.loyalty, -1);
    assert.equal(stopped.state.environs[envId]!.missionGroups.length, 0);
    assert.ok(!stopped.events.some(e => e.kind === "missions.drawn"));
    const maximum = step(more, draw, chance).state;
    assert.equal(maximum.planets["planet_1"]!.loyalty, -2);
    assert.equal(maximum.environs[envId]!.missionGroups.length, 0);

    // The last ordinary draw misses. The matching card is only reachable with a bonus.
    const lastDraw = determinize({ ...obs, missionDraw: { environId: envId, drawCount: 1, drawLimit: 2 } },
      rules, { actionDeckOrder: ["card_miss", "card_hit"] }, deriveDecisionRng("last-draw", 1, 1));
    const capped = step(lastDraw, draw, chance);
    assert.equal(capped.state.phase, "turn_end_heal");
    assert.equal(capped.state.missionDraw, null);
    assert.equal(capped.state.planets["planet_1"]!.loyalty, 1);
    assert.equal(step(capped.state, draw, chance).state, capped.state);
    const bonusRules = { ...rules, catalog: { ...rules.catalog, missions: rules.catalog.missions.map(m =>
      ({ ...m, bonusDrawFormula: { terms: [{ kind: "constant" as const, value: 1 }] } })) } };
    const bonusSim = determinize({ ...obs, missionDraw: null }, bonusRules,
      { actionDeckOrder: ["card_miss", "card_hit"] }, deriveDecisionRng("bonus", 1, 1));
    const limited = step(bonusSim, draw, chance).state;
    assert.equal(limited.activeDecisionKind, "missions.bonusOrder");
    const bonus = buildLegalActionSpace(projectSimStateForSide(limited, "insurgent", bonusRules), bonusRules).enumerate()[0]!;
    assert.equal(bonus.type, "missions.bonusOrder");
    const finished = step(limited, bonus, chance).state;
    assert.equal(finished.planets["planet_1"]!.loyalty, 0);
    assert.equal(finished.phase, "turn_end_heal");

    // 1. Non-matching card ("R" vs mission "D") leaves accumulatedLetters=1 and loyalty=1 untouched!
    const afterMiss = step(sim, { type: "missions.drawOrStop", data: { decision: "draw" } }, chance);
    assert.equal(afterMiss.state.environs[envId]!.missionGroups[0]!.accumulatedLetters, 1);
    assert.equal(afterMiss.state.planets["planet_1"]!.loyalty, 1);

    // 2. Matching card ("D" vs mission "D") reaches minLetters=2, completes group, and applies shift_loyalty (-1 => 0)!
    const afterHit = step(afterMiss.state, { type: "missions.drawOrStop", data: { decision: "draw" } }, chance);
    assert.equal(afterHit.state.environs[envId]!.missionGroups.length, 0);
    assert.equal(afterHit.state.planets["planet_1"]!.loyalty, 0);
  });

  it("5069412722: includes selected leader's leadership rating in military search strength", () => {
    const baseRules = makeRules("star_system", "disabled");
    const rules: PublicRules = {
      ...baseRules,
      catalog: {
        ...baseRules.catalog,
        characters: [
          { id: "op_ldr", name: "Commander", role: "hegemony", combat: 2, endurance: 3, intelligence: 2, leadership: 3 },
          { id: "op_hider", name: "Hider", role: "insurgent", combat: 1, endurance: 3, intelligence: 2, leadership: 0 },
        ] as never,
      },
    };
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("star_system", "disabled", "hegemony", 1),
      phase: "search",
      activeTurnRole: "insurgent",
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
              military: [
                {
                  kind: "revealed_unit",
                  unitId: "u_heg_3",
                  templateId: "tpl_heg_heavy",
                  role: "hegemony",
                  environCombat: 3,
                  mobile: true,
                },
              ],
              operatives: [
                {
                  id: "op_ldr",
                  role: "hegemony",
                  environId: "env_1_a",
                  lane: "military_stack",
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  transportId: null,
                  guardedById: null,
                },
                {
                  id: "op_hider",
                  role: "insurgent",
                  environId: "env_1_a",
                  lane: "mission_stack",
                  wounds: 0,
                  detected: true,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: null,
                  possessionCount: null,
                  transportId: null,
                  guardedById: null,
                },
              ],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("mil-search-leader-seed", 1, 1));
    const searches = (view: ObservedStateV2) => buildLegalActionSpace(view, rules).enumerate()
      .filter(a => a.type === "search.declare");
    const area = obs.planets[0]!.environs[0]!;
    const pair = { ...obs, planets: [{ ...obs.planets[0]!, environs: [{ ...area, operatives: [
      ...area.operatives, { ...area.operatives[0]!, id: "scout" }] }] }] };
    const pairRules = { ...rules, catalog: { ...rules.catalog, characters: [
      ...rules.catalog.characters, { ...rules.catalog.characters[0]!, id: "scout" }] } };
    const prompt = { kind: "search.declare" as const, context: { environId: area.id } };
    for (const space of [buildLegalActionSpace(pair, pairRules, prompt), buildLegalActionSpace(pair, pairRules)]) {
      for (const leaderId of [null, "op_ldr", "scout"]) {
        assert.ok(space.contains({ type: "search.declare", data: { environId: area.id, searchType: "military", leaderId } }));
      }
      for (const searcherIds of [["op_ldr"], ["scout"], ["op_ldr", "scout"]]) {
        assert.ok(space.contains({ type: "search.declare", data: { environId: area.id, searchType: "operative", searcherIds } }));
      }
    }
    const led = searchWithoutItems(determinize(pair, pairRules, {}, deriveDecisionRng("searchers", 1, 1)),
      { type: "search.declare", data: { environId: area.id, searchType: "military", leaderId: "op_ldr" } },
      EnumeratingChanceSource.withFixedChoices([5]));
    const followup = projectSimStateForSide(led.state, "hegemony", pairRules);
    assert.deepEqual(followup.consumedSearcherIds, ["op_ldr"]);
    assert.deepEqual(projectSimStateForSide(led.state, "insurgent", pairRules).consumedSearcherIds, []);
    assert.deepEqual(searches(followup).map(a => a.data?.["searcherIds"]), [["scout"]]);
    assert.deepEqual(searches(obs).map(a => a.data?.["searchType"]), ["military", "military", "operative"]);
    const miss = searchWithoutItems(sim, searches(obs)[2]!, EnumeratingChanceSource.withFixedChoices([5]));
    const remaining = searches(projectSimStateForSide(miss.state, "hegemony", rules));
    assert.deepEqual(remaining.map(a => a.data?.["searchType"]), ["military"]);
    for (const persist of [false, true]) {
      const searched = searchWithoutItems({ ...miss.state, persistInspectedMobileVisibility: persist },
        remaining[0]!, EnumeratingChanceSource.withFixedChoices([5]));
      const later = step(searched.state, { type: "advance_phase" }, EnumeratingChanceSource.withFixedChoices([]));
      const enemy = projectSimStateForSide(later.state, "insurgent", rules);
      assert.equal(enemy.planets[0]!.environs[0]!.military[0]!.kind, persist ? "revealed_unit" : "concealed_stack");
    }

    // Military strength 3 + leader leadership 3 = searchValue 6; hidingValue = 2 (row "2-3", col "4-6" => threshold 2).
    // Die 2 (index 1) MUST SUCCEED (without leader, SV 3 => col "2-3" threshold 1 would fail)!
    const res = searchWithoutItems(
      sim,
      { type: "search.declare", data: { environId: "env_1_a", searchType: "military", leaderId: "op_ldr", hidingValue: 2 } },
      EnumeratingChanceSource.withFixedChoices([1, 0]),
    );
    const evt = res.events.find((e) => e.kind === "search.resolved");
    assert.ok(evt !== undefined);
    assert.equal(evt.data["searchValue"], 6);
    assert.equal(evt.data["found"], true);
  });

  it("5069412724: enumerates active healing choices (medicOperativeId & healing possession) alongside pass for turn.heal", () => {
    const baseRules = makeRules("star_system", "disabled");
    const rules: PublicRules = {
      ...baseRules,
      catalog: {
        ...baseRules.catalog,
        characters: [
          {
            id: "op_medic",
            name: "Field Medic",
            role: "insurgent",
            combat: 2,
            endurance: 3,
            intelligence: 2,
            navigation: 0,
            leadership: 0,
            traits: [
              {
                id: "trait_medic",
                name: "Medic",
                trigger: "turn_start",
                effects: [{ kind: "heal_operatives" }],
              },
            ],
          },
        ] as never,
        possessions: [
          {
            id: "pos_medikit",
            name: "Field Medikit",
            modes: [
              {
                id: "mode_heal",
                label: "Heal Stack",
                durability: { kind: "breakdown", rollCadence: "per_use", failOn: [6], returnToDeck: true, effectStillApplies: true },
                trigger: "turn_start",
                effects: [{ kind: "heal_operatives" }],
              },
            ],
          },
        ] as never,
      },
    };
    const baseObs = makeObservedFixture("star_system", "disabled", "insurgent", 1);
    const envId = baseObs.planets[0]!.environs[0]!.id;
    const obs: ObservedStateV2 = {
      ...baseObs,
      phase: "turn_start_heal",
      activeTurnRole: "insurgent",
      planets: [
        {
          ...baseObs.planets[0]!,
          environs: [
            {
              ...baseObs.planets[0]!.environs[0]!,
              operatives: [
                {
                  id: "op_medic",
                  role: "insurgent",
                  environId: envId,
                  lane: "mission_stack",
                  wounds: 1,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: ["pos_medikit"],
                  possessionCount: 1,
                  transportId: null,
                  guardedById: null,
                },
              ],
            },
          ],
        },
      ],
    };

    const actions = buildLegalActionSpace(obs, rules, { kind: "turn.heal", context: {} }).enumerate();
    assert.equal(actions.some((a) => a.type === "turn.heal" && a.data?.["pass"] === true), true);
    assert.equal(
      actions.some((a) => a.type === "turn.heal" && a.data?.["medicOperativeId"] === "op_medic"),
      true,
      "Expected medicOperativeId choice for eligible medic",
    );
    assert.equal(
      actions.some(
        (a) =>
          a.type === "turn.heal" &&
          a.data?.["possessionId"] === "pos_medikit" &&
          a.data?.["modeId"] === "mode_heal",
      ),
      true,
      "Expected healing possession choice for owned medikit",
    );
    const sim = determinize(obs, rules, {}, deriveDecisionRng("medikit", 1, 1));
    const use = actions.find(a => a.data?.["possessionId"] === "pos_medikit")!;
    const branches = new EnumeratingChanceSource().enumerateBranches(chance => step(sim, use, chance));
    assert.equal(branches.length, 6);
    for (const face of [1, 6]) {
      const result = step(sim, use, EnumeratingChanceSource.withFixedChoices([face - 1]));
      const medic = result.state.environs[envId]!.operatives[0]!;
      assert.equal(medic.wounds, 0);
      assert.deepEqual(medic.ownedPossessionIds, face === 6 ? [] : ["pos_medikit"]);
      assert.equal(medic.possessionCount, face === 6 ? 0 : 1);
    }
    const single = step({ ...sim, possessions: [{ id: "pos_medikit", modes: [
      { id: "mode_heal", durability: { kind: "single_use", returnToDeck: false } },
    ] }] as never }, use, EnumeratingChanceSource.withFixedChoices([]));
    assert.deepEqual(single.state.environs[envId]!.operatives[0]!.ownedPossessionIds, []);
  });

  it("5069462613: submits a nonempty assignment from a live mission prompt", async () => {
    const loaded = loadCampaignPackFromDir(path.resolve("examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const { host } = createStarSystemSession(loaded.value, "scn_flashpoint", "missions-assign-enum-seed");
    const ins = host.createPlayerSession("insurgent");
    const heg = host.createPlayerSession("hegemony");
    for (let i = 0; i < 12; i++) {
      const session = (await ins.getActiveDecision()) ? ins : heg;
      const req = await session.getActiveDecision();
      assert.ok(req);
      if (req.kind === "missions.assign") break;
      const payload = req.kind === "setup.placeForces"
        ? { operativeEnvironId: session === ins ? "env_04" : "env_01" }
        : req.kind === "custody.reassignTransport"
          ? { transportId: req.context["transportId"], ownerOperativeId: null }
          : req.kind === "ops.move" ? { done: true } : { pass: true };
      const result = await session.submitDecision({
        decisionToken: req.decisionToken, action: { kind: req.kind, payload },
      });
      assert.ok(result.ok, req.kind);
    }

    const req = await ins.getActiveDecision();
    assert.ok(req && req.kind === "missions.assign");
    const { observed, catalog } = host.getRoleView("insurgent");
    const rules = { rulesHash: "live-mission", ruleset: catalog.ruleset, catalog };
    const snapshot = await ins.getSnapshot();
    const actions = buildLegalActionSpace(snapshot, rules, req).enumerate();
    const groupRules: PublicRules = { ...rules, catalog: { ...catalog,
      characters: catalog.characters.slice(0, 2).map((c, i) => ({ ...c, diplomacy: i ? 4 : 1 })),
      missions: [{ ...catalog.missions.find(m => m.role === "insurgent" && m.code === "D")!,
        assignPrerequisites: [{ kind: "group_any_min_stat", stat: "diplomacy", min: 3, useEffective: false }] }],
    } };
    for (const members of [groupRules.catalog.characters, [...groupRules.catalog.characters].reverse()]) {
      const view: ObservedStateV2 = { ...snapshot, planets: snapshot.planets.slice(0, 1).map(p => ({
        ...p, environs: p.environs.slice(0, 1).map(e => ({ ...e, operatives: members.map(c => ({
          id: c.id, role: "insurgent", environId: e.id, lane: "mission_stack", wounds: 0, detected: false,
          actedThisTurn: false, disabledThisPhase: false, ownedPossessionIds: [], possessionCount: 0,
          transportId: null, guardedById: null,
        })) })),
      })) };
      assert.ok(buildLegalActionSpace(view, groupRules, req).enumerate().some(a =>
        (a.data?.["assignments"] as { memberIds: string[] }[])[0]?.memberIds.length === 2));
    }
    const jointRules: PublicRules = { ...groupRules, catalog: { ...groupRules.catalog,
      missions: [{ ...groupRules.catalog.missions[0]!, assignPrerequisites: [] }],
    } };
    const base = snapshot.planets[0]!;
    const jointView: ObservedStateV2 = { ...snapshot, planets: [{ ...base,
      environs: jointRules.catalog.characters.map((c, i) => ({
        ...base.environs[0]!, id: "env" + i, hasInsurgentCamp: false, missionGroups: [], military: [],
        operatives: [{ id: c.id, role: "insurgent", environId: "env" + i, lane: "mission_stack",
          wounds: 0, detected: false, actedThisTurn: false, disabledThisPhase: false,
          ownedPossessionIds: [], possessionCount: 0, transportId: null, guardedById: null }],
      })),
    }] };
    const together: ObservedStateV2 = { ...jointView, planets: [{ ...base, environs: [{
      ...jointView.planets[0]!.environs[0]!, operatives: jointView.planets[0]!.environs.flatMap(e =>
        e.operatives.map(op => ({ ...op, environId: "env0" }))),
    }] }] };
    const crowded = together.planets[0]!.environs[0]!;
    const large = buildLegalActionSpace({ ...together, planets: [{ ...base, environs: [{ ...crowded,
      operatives: Array.from({ length: 10 }, (_, i) => ({ ...crowded.operatives[0]!, id: "crew" + i })),
    }] }] }, { ...jointRules, catalog: { ...jointRules.catalog,
      missions: (["B", "C", "D", "F", "G", "I", "P", "S", "T"] as const)
        .map(code => ({ ...jointRules.catalog.missions[0]!, code })) } }, req);
    assert.equal(large.categories()[0]!.count, 10_000_000_000);
    assert.ok(large.contains(large.sample(deriveDecisionRng("large", 1, 1))));
    const rebellionRules = { ...jointRules, catalog: { ...jointRules.catalog,
      missions: [catalog.missions.find(m => m.role === "insurgent" && m.code === "R")!, ...jointRules.catalog.missions],
    } };
    const rebellion = (loyalty: number) => buildLegalActionSpace({ ...together,
      planets: together.planets.map(p => ({ ...p, loyalty, controlState: "hegemony_controlled" })),
    }, rebellionRules, req);
    const plan = jointRules.catalog.characters.map((c, i) => ({
      missionCode: i ? "R" : "D", environId: "env0", memberIds: [c.id],
    }));
    const start = { type: "missions.assign", data: { assignments: plan } };
    assert.ok(rebellion(0).contains(start));
    assert.ok(rebellion(0).enumerate().some(a =>
      (a.data!["assignments"] as { missionCode: string }[]).map(g => g.missionCode).join() === "D,R"));
    assert.ok(!rebellion(0).contains({ type: start.type, data: { assignments: [plan[1]] } }));
    assert.ok(!rebellion(1).contains(start));
    assert.ok(rebellion(-2).contains({ type: start.type, data: { assignments: [plan[1]] } }));
    const splitSpace = buildLegalActionSpace(together, { ...jointRules, catalog: { ...jointRules.catalog,
      missions: [...jointRules.catalog.missions, { ...jointRules.catalog.missions[0]!, code: "C" }],
    } }, req);
    const split = jointRules.catalog.characters.map((c, i) => ({
      missionCode: i ? "C" : "D", environId: "env0", memberIds: [c.id],
    }));
    assert.ok(splitSpace.contains({ type: "missions.assign", data: { assignments: split } }));
    assert.equal(splitSpace.enumerate().length, 9);
    for (const action of splitSpace.enumerate()) {
      const members = (action.data!["assignments"] as { memberIds: string[] }[]).flatMap(a => a.memberIds);
      assert.equal(members.length, new Set(members).size);
    }
    const space = buildLegalActionSpace(jointView, jointRules, req);
    assert.deepEqual(space.categories(), [{ category: "missions.assign", count: 4 }]);
    const plans = space.enumerate();
    assert.equal(plans.length, 4);
    assert.deepEqual(space.enumerate(2), plans.slice(0, 2));
    assert.ok(plans.every(plan => space.contains(plan)));
    assert.ok(space.contains(space.sample(deriveDecisionRng("joint", 1, 1))));
    const both = plans[1]!;
    const orders = both.data?.["assignments"] as { environId: string }[];
    assert.deepEqual(orders.map(o => o.environId), ["env0", "env1"]);
    assert.ok(!space.contains({ type: both.type, data: { assignments: [orders[0], orders[0]] } }));
    const committed = step(determinize(jointView, jointRules, {}, deriveDecisionRng("joint", 2, 1)),
      both, EnumeratingChanceSource.withFixedChoices([])).state;
    assert.deepEqual(Object.values(committed.environs).map(e => e.missionGroups.length), [1, 1]);
    const campView = {
      ...snapshot,
      planets: snapshot.planets.map(p => ({
        ...p, controlState: "hegemony_controlled",
        environs: p.environs.map(e => ({ ...e, operatives: [], hasInsurgentCamp: true })),
      })),
    };
    const campId = campView.planets[0]!.environs[0]!.id;
    const campActions = buildLegalActionSpace(campView, rules, {
      kind: req.kind, context: { usableCampEnvironIds: [campId] },
    });
    assert.ok(campActions.contains({
      type: "missions.assign",
      data: { assignments: [{ environId: campId, missionCode: "D", isCamp: true, memberIds: [] }] },
    }));
    for (const action of campActions.enumerate()) {
      for (const assignment of action.data!["assignments"] as { environId: string }[]) {
        assert.equal(assignment.environId, campId);
      }
    }

    assert.ok(actions.some(a => (a.data?.["assignments"] as unknown[]).length === 0));
    const kernel = createIntentKernel();
    for (const action of actions) {
      const validation = kernel.validateIntent(observed, observed.visiblePrompts![0]!,
        { kind: "missions.assign", payload: action.data! }, catalog);
      assert.ok(validation.valid, JSON.stringify(action));
    }
    const choice = actions.find(a => (a.data?.["assignments"] as unknown[]).length > 0);
    assert.ok(choice);
    const entry = { ...snapshot, activeDecisionKind: null, hasActiveDecision: false };
    assert.ok(buildLegalActionSpace(entry, rules).contains(choice));
    const sim = determinize(entry, rules, {}, deriveDecisionRng("assignment", 1, 1));
    const chance = new RngChanceSource(deriveDecisionRng("assignment", 2, 1));
    const assigned = step(sim, choice, chance);
    const group = Object.values(assigned.state.environs).flatMap(e => e.missionGroups)[0]!;
    assert.equal(assigned.state.phase, sim.phase);
    assert.ok(group.memberIds.length > 0);
    assert.equal(group.accumulatedLetters, 0);
    const projected = projectSimStateForSide(assigned.state, "insurgent", rules);
    assert.ok(buildLegalActionSpace(projected, rules).enumerate().some(a =>
      a.type === "missions.drawOrStop" && a.data?.["environId"] === group.environId));
    const stopped = step(assigned.state, {
      type: "missions.drawOrStop", data: { decision: "stop", environId: group.environId },
    }, chance);
    assert.notEqual(stopped.state.phase, sim.phase);
    assert.notEqual(step(sim, { type: "missions.assign", data: { assignments: [] } }, chance).state.phase, sim.phase);
    const result = await ins.submitDecision({
      decisionToken: req.decisionToken, action: { kind: req.kind, payload: choice.data! },
    });
    assert.ok(result.ok);
    assert.ok(Object.values(host.getStateSnapshot().board!.missionGroups).some(g => g.memberIds.length > 0));
  });

  it("5069462616: samples real Action Deck card IDs when particle omits actionDeckOrder and awards matching mission letter", () => {
    const baseRules = makeRules("star_system", "disabled");
    const rules: PublicRules = {
      ...baseRules,
      catalog: {
        ...baseRules.catalog,
        actionCards: [
          {
            id: "real_card_d",
            urban: { letters: ["D"], event: { id: "e1", tags: [], targetScope: "environ", effects: [] } },
            special: { letters: ["D"], event: { id: "e2", tags: [], targetScope: "environ", effects: [] } },
            wild: { letters: ["D"], event: { id: "e3", tags: [], targetScope: "environ", effects: [] } },
          },
        ] as never,
        missions: [
          {
            id: "mis_ins_d",
            code: "D",
            role: "insurgent",
            name: "Diplomacy",
            allowedForCamp: false,
            minLetters: 3,
            maxLetters: 3,
            multiLetterBehavior: "immediate_single",
            assignPrerequisites: [],
            bonusDrawFormula: { kind: "none" },
            outcomesByLetterCount: { "3": [{ kind: "shift_loyalty", allowTriggerRebellion: false, delta: 1, direction: "toward_actor" }] },
            availableTiers: ["star_system"],
          },
        ] as never,
      },
    };
    const baseObs = makeObservedFixture("star_system", "disabled", "insurgent", 1);
    const envId = baseObs.planets[0]!.environs[0]!.id;
    const obs: ObservedStateV2 = {
      ...baseObs,
      phase: "mission",
      missionDraw: { environId: envId, drawCount: 0, drawLimit: 2 },
      activeTurnRole: "insurgent",
      deckSummary: { drawPileCount: 1, discardPileCount: 0, resolvingCount: 0, reservedBonusCount: 0 },
      planets: [
        {
          ...baseObs.planets[0]!,
          environs: [
            {
              ...baseObs.planets[0]!.environs[0]!,
              missionGroups: [
                {
                  id: "grp_d",
                  role: "insurgent",
                  environId: envId,
                  missionCode: "D",
                  memberIds: ["op_ins_1"],
                  isCamp: false,
                  accumulatedLetters: 0,
                  aborted: false,
                },
              ],
            },
          ],
        },
      ],
    };

    // Empty particle ({}) -> determinize() MUST populate drawPile with real_card_d (not sim_card_1)
    const sim = determinize(obs, rules, {}, deriveDecisionRng("sample-real-card-seed", 1, 1));
    assert.deepEqual(sim.deck?.drawPile, ["real_card_d"]);

    const card = rules.catalog.actionCards![0]!;
    const largerCatalog = { ...rules.catalog, actionCards: [card, { ...card, id: "second" }, { ...card, id: "third" }] };
    const sample = () => determinize(
      { ...obs, deckSummary: { ...obs.deckSummary!, drawPileCount: 3 } },
      { ...rules, catalog: largerCatalog },
      { actionDeckOrder: ["second"] },
      deriveDecisionRng("partial-order", 1, 1),
    ).deck!.drawPile;
    const split = determinize(
      { ...obs, deckSummary: { drawPileCount: 0, discardPileCount: 1, resolvingCount: 1, reservedBonusCount: 1 } },
      { ...rules, catalog: largerCatalog }, {}, deriveDecisionRng("split-zones", 1, 1),
    );
    const restored = step(split, { type: "missions.drawOrStop", data: { decision: "stop" } },
      EnumeratingChanceSource.withFixedChoices([])).state.deck!;
    assert.deepEqual(restored.drawPile.slice().sort(), ["real_card_d", "second", "third"]);
    assert.equal(restored.discardPileCount + restored.resolvingCount + restored.reservedBonusCount, 0);
    const pile = sample();
    assert.equal(pile[0], "second");
    assert.deepEqual(new Set(pile), new Set(["real_card_d", "second", "third"]));
    assert.deepEqual(sample(), pile);

    const drawRes = step(
      sim,
      { type: "missions.drawOrStop", data: { decision: "draw" } },
      new RngChanceSource(deriveDecisionRng("sample-real-card-seed", 2, 1)),
    );
    assert.equal(drawRes.state.environs[envId]!.missionGroups[0]!.accumulatedLetters, 1);
  });

  it("keeps movement open after confirming or changing a prisoner's guard", () => {
    const rules = makeRules("star_system", "disabled");
    const base = makeObservedFixture("star_system", "disabled", "hegemony", 1);
    const obs: ObservedStateV2 = { ...base, activeTurnRole: "hegemony", phase: "movement",
      hasActiveDecision: true, activeDecisionKind: "ops.prisoners", prisonerContext: { prisonerIds: ["p"] },
      planets: base.planets.map(p => ({ ...p, environs: p.environs.map(e => ({ ...e,
        operatives: e.id === "env_1_a" ? ["p", "guard"].map(id => ({
          id, role: id === "p" ? "insurgent" : "hegemony", lane: id === "p" ? "prisoner" : "mission_stack",
          guardedById: id === "p" ? "guard" : null, detected: false, environId: e.id, transportId: null,
          wounds: 0, actedThisTurn: false, disabledThisPhase: false, ownedPossessionIds: [], possessionCount: 0,
        })) : [],
      })) })),
    };
    const custody = determinize({ ...obs, activeDecisionKind: "custody.reassignTransport",
      prisonerContext: { environId: "env_1_a", transportId: "ship", eligibleOwnerIds: ["guard"], transportDamaged: true },
    }, rules, {}, deriveDecisionRng("transport", 1, 1));
    const options = buildLegalActionSpace(projectSimStateForSide(custody, "hegemony", rules), rules).enumerate();
    assert.equal(options.length, 2);
    assert.equal(projectSimStateForSide(custody, "insurgent", rules).prisonerContext, null);
    for (const action of options) {
      const result = step(custody, action, EnumeratingChanceSource.withFixedChoices([])).state;
      assert.equal(result.phase, "movement");
      assert.equal(result.prisonerContext, null);
      const guard = result.environs["env_1_a"]!.operatives.find(o => o.id === "guard")!;
      const accepted = action.data?.["ownerOperativeId"] === "guard";
      assert.equal(guard.transportId, accepted ? "ship" : null);
      assert.equal(!!guard.transportDamaged, accepted);
    }
    const sim = determinize(obs, rules, {}, deriveDecisionRng("guards", 1, 1));
    const chance = EnumeratingChanceSource.withFixedChoices([]);
    const move = { type: "ops.move", data: { mode: "foot", originEnvironId: "env_1_a",
      destinationEnvironId: "env_1_b", passengerIds: ["guard"], cohortIds: ["guard"] } };
    const done = { type: "ops.move", data: { done: true } };
    const moved = step(sim, move, chance).state;
    const pending = step(moved, done, chance).state;
    assert.equal(pending.activeDecisionKind, "custody.assignGuard");
    const guards = buildLegalActionSpace(projectSimStateForSide(pending, "hegemony", rules), rules).enumerate();
    assert.equal(guards.length, 1);
    const assigned = step(pending, guards[0]!, chance).state;
    assert.equal(assigned.phase, "reaction");
    assert.equal(assigned.environs["env_1_a"]!.operatives[0]!.guardedById, "u_hegemony_1");
    const area = moved.environs["env_1_a"]!;
    const freed = step<SimState>({ ...moved, environs: { ...moved.environs,
      env_1_a: { ...area, unitIds: [] } } }, done, chance).state;
    assert.equal(freed.phase, "reaction");
    assert.equal(freed.environs["env_1_a"]!.operatives[0]!.lane, "mission_stack");
    assert.equal(freed.environs["env_1_a"]!.operatives[0]!.guardedById, null);
    const prompt = { kind: "ops.reorganize" as const, context: { eligibleEnvironIds: ["env_1_a"] } };
    const join = { type: "ops.reorganize", data: { environId: "env_1_a", militaryStackOperativeIds: ["guard"] } };
    assert.ok(buildLegalActionSpace(obs, rules, prompt).contains(join));
    const original = sim.environs["env_1_a"]!;
    const confirmed = step<SimState>({ ...sim, environs: { ...sim.environs, [original.id]: {
      ...original, operatives: original.operatives.map(o => o.id === "guard" ? { ...o, detected: true } : o) } } },
      { type: "ops.reorganize", data: { environId: original.id, missionStackOperativeIds: ["guard"] } }, chance);
    assert.equal(confirmed.state.environs[original.id]!.operatives[1]!.detected, true);
    const joined = step(sim, join, chance).state;
    assert.equal(joined.environs["env_1_a"]!.operatives[1]!.lane, "military_stack");
    const pair: SimState = { ...joined, phase: "movement", activeTurnRole: "hegemony",
      units: { ...joined.units, extra: { ...joined.units["u_hegemony_1"]!, id: "extra", environId: "env_1_b" } },
      environs: { ...joined.environs, env_1_b: { ...joined.environs["env_1_b"]!, unitIds: ["extra"],
        operatives: [{ ...joined.environs["env_1_a"]!.operatives[1]!, id: "guard2", environId: "env_1_b" }] } } };
    const both = { type: "ops.reorganize", data: { missionStackOperativeIds: ["guard", "guard2"] } };
    const firstArea: SimState = { ...pair, activeDecisionKind: "ops.reorganize", hasActiveDecision: true,
      activeDecisionOwnerRole: "hegemony", reorganizationContext: {
        environId: "env_1_a", eligibleEnvironIds: ["env_1_a", "env_1_b"] } };
    const firstSpace = buildLegalActionSpace(projectSimStateForSide(firstArea, "hegemony", rules), rules);
    assert.ok(!firstSpace.contains(both));
    const firstMove = { type: "ops.reorganize", data: { environId: "env_1_a", missionStackOperativeIds: ["guard"] } };
    assert.ok(firstSpace.contains(firstMove));
    const secondArea = step(firstArea, firstMove, chance).state;
    assert.equal(secondArea.reorganizationContext?.["environId"], "env_1_b");
    const secondMove = { type: "ops.reorganize", data: { environId: "env_1_b", missionStackOperativeIds: ["guard2"] } };
    assert.ok(buildLegalActionSpace(projectSimStateForSide(secondArea, "hegemony", rules), rules).contains(secondMove));
    const reorganized = step(secondArea, secondMove, chance).state;
    assert.equal(reorganized.environs["env_1_a"]!.operatives[1]!.lane, "mission_stack");
    assert.equal(reorganized.environs["env_1_b"]!.operatives[0]!.lane, "mission_stack");
    const leave = { type: "ops.reorganize", data: { environId: "env_1_a", missionStackOperativeIds: ["guard"] } };
    assert.ok(buildLegalActionSpace(projectSimStateForSide(joined, "hegemony", rules), rules, prompt).contains(leave));
    assert.equal(step<SimState>({ ...joined, phase: "movement" }, leave, chance).state
      .environs["env_1_a"]!.operatives[1]!.lane, "mission_stack");
    const choices = buildLegalActionSpace(obs, rules).enumerate();
    assert.equal(choices.length, 2);
    for (const action of choices) {
      const next = step(sim, action, EnumeratingChanceSource.withFixedChoices([])).state;
      assert.equal(next.phase, "movement");
      assert.equal(next.activeDecisionKind, "ops.move");
      assert.equal(next.environs["env_1_a"]!.operatives[0]!.guardedById,
        (action.data?.["assignments"] as unknown[]).length ? "u_hegemony_1" : "guard");
      assert.ok(buildLegalActionSpace(projectSimStateForSide(next, "hegemony", rules), rules)
        .enumerate().some(a => a.type === "ops.move" && !a.data?.["pass"]));
    }
  });

  it("separates character movement and resumes squad combat after a live loss", () => {
    for (const tier of ["province", "galactic"] as const) {
      const rules = makeRules(tier, "disabled");
      const base = makeObservedFixture(tier, "disabled", "insurgent", 1);
      const obs: ObservedStateV2 = { ...base, phase: "character_movement", hasActiveDecision: false,
        activeDecisionKind: null, planets: base.planets.map(p => ({ ...p, environs: p.environs.map(e => ({ ...e,
          operatives: e.id === "env_1_a" ? [{ id: "leader", role: "insurgent", environId: e.id,
            lane: "military_stack", wounds: 0, disabledThisPhase: false, actedThisTurn: false, detected: false,
            transportId: null, guardedById: null, ownedPossessionIds: [], possessionCount: 0 }] : [],
        })) })) };
      const walking: ObservedStateV2 = { ...obs, planets: obs.planets.map(p => ({ ...p,
        environs: p.environs.map(e => ({ ...e, operatives: e.operatives.map(o => ({ ...o, lane: "mission_stack" })) })) })) };
      const moves = buildLegalActionSpace(walking, rules).enumerate().filter(a => a.type === "ops.move");
      assert.ok(moves.length && moves.every(a => a.data?.["mode"] === "foot"));
      for (const phase of ["interplanetary_movement", "surface_movement_and_landings"] as const) {
        assert.ok(!buildLegalActionSpace({ ...walking, phase }, rules).enumerate().some(a => a.data?.["mode"] === "foot"));
      }
      const both = determinize({ ...obs, phase: "environ_military_combat", activeDecisionKind: "loss.allocate",
        hasActiveDecision: true, lossContext: { environId: "env_1_a", context: "military_combat",
          eligibleUnitIds: ["u_insurgent_1"], maxFeasibleRemoval: 3, opposingLossCeiling: 12 } },
        rules, {}, deriveDecisionRng("loss", 1, 1));
      const waiting = step(both, { type: "loss.allocate", data: { unitIds: ["u_insurgent_1"] } },
        EnumeratingChanceSource.withFixedChoices([])).state;
      assert.equal(waiting.activeDecisionOwnerRole, "hegemony");
      assert.equal(waiting.activeDecisionKind, "loss.allocate");
      assert.deepEqual(waiting.units, both.units);
      const completed = step(waiting, { type: "loss.allocate", data: { unitIds: waiting.lossContext?.["eligibleUnitIds"] } },
        EnumeratingChanceSource.withFixedChoices([])).state;
      assert.deepEqual(completed.environs["env_1_a"]!.unitIds, []);
      const battle = determinize({ ...obs, phase: "environ_military_combat", activeDecisionKind: "loss.allocate",
        hasActiveDecision: true, lossContext: { environId: "env_1_a", context: "military_combat" } },
        rules, {}, deriveDecisionRng("loss", 1, 1));
      const result = step(battle, { type: "loss.allocate", data: { unitIds: ["u_insurgent_1"] } },
        EnumeratingChanceSource.withFixedChoices([])).state;
      assert.equal(result.activeDecisionKind, "opcombat.engage");
      assert.equal(result.activeDecisionOwnerRole, "hegemony");
      assert.equal(result.operativeCombatContext?.["source"], "squad");
      assert.deepEqual(result.operativeCombatContext?.["defenderIds"], ["leader"]);
    }
  });

  it("banks Gain Allies by deploying a friendly reserve once and preserving stack detection", () => {
    const loaded = loadCampaignPackFromDir(path.resolve("examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const { host } = createStarSystemSession(loaded.value, "scn_flashpoint", "allies");
    const { catalog } = host.getRoleView("insurgent");
    const base = host.getObservedStateV2("insurgent");
    const obs: ObservedStateV2 = { ...base, phase: "mission", activeTurnRole: "insurgent",
      planets: base.planets.map(p => ({ ...p, environs: p.environs.map(e => ({ ...e,
        operatives: e.id === "env_01" ? [{ id: "op_ins_01", role: "insurgent", environId: e.id,
          lane: "mission_stack", wounds: 0, disabledThisPhase: false, actedThisTurn: true, detected: true,
          transportId: null, guardedById: null, ownedPossessionIds: [], possessionCount: 0 }] : [],
        missionGroups: e.id === "env_01" ? [{ id: "group", role: "insurgent", missionCode: "G",
          memberIds: ["op_ins_01"], isCamp: false, environId: e.id, accumulatedLetters: 1, aborted: false }] : [],
      })) })),
    };
    const rules = { rulesHash: "allies", ruleset: catalog.ruleset, catalog };
    const sim = determinize(obs, rules, { reserveOperativeIdsByRole: { hegemony: ["op_heg_04"] } },
      deriveDecisionRng("allies", 1, 1));
    const bank = { type: "missions.bankOrContinue", data: { decision: "bank", groupId: "group" } };
    const area = sim.environs["env_01"]!;
    const item = catalog.possessions[0]!.id;
    const scavenge = (members: string[], available: string[]) => {
      const sampled = determinize(obs, rules, { availablePossessionIds: available }, deriveDecisionRng("reward", 1, 1));
      return step<SimState>({ ...sampled, environs: { ...sampled.environs, env_01: { ...area,
        operatives: members.map(id => ({ ...area.operatives[0]!, id })),
        missionGroups: [{ ...area.missionGroups[0]!, missionCode: "P", memberIds: members }],
      } } }, bank, EnumeratingChanceSource.withFixedChoices([])).state;
    };
    assert.deepEqual(scavenge(["a"], [item]).environs["env_01"]!.operatives[0]!.ownedPossessionIds, [item]);
    assert.deepEqual(scavenge(["a"], []).environs["env_01"]!.operatives[0]!.ownedPossessionIds, []);
    const choice = scavenge(["a", "b"], [item]);
    assert.equal(choice.activeDecisionKind, "reward.assign");
    const granted = step(choice, { type: "reward.assign", data: { recipientOperativeId: "b" } },
      EnumeratingChanceSource.withFixedChoices([])).state;
    assert.deepEqual(granted.environs["env_01"]!.operatives.map(o => o.ownedPossessionIds), [[], [item]]);
    const prisoner = { ...area.operatives[0]!, detected: false, lane: "prisoner" as const, guardedById: "guard" };
    const rescue = step<SimState>({ ...sim, missionDefsByKey: { ...sim.missionDefsByKey,
      "insurgent:F": { ...sim.missionDefsByKey!["insurgent:F"]!, outcomesByLetterCount: {
        "1": [{ kind: "free_prisoners", maxCount: 1, scope: "environ" }, { kind: "establish_camp" }],
      } },
    }, environs: { ...sim.environs, env_01: { ...area,
      missionGroups: [{ ...area.missionGroups[0]!, missionCode: "F" }],
      operatives: [...area.operatives, { ...prisoner, id: "b" }, { ...prisoner, id: "a" },
        { ...prisoner, id: "enemy", role: "hegemony", guardedById: "op_ins_01" },
        { ...prisoner, id: "guard", role: "hegemony", lane: "military_stack", guardedById: null }],
    } } }, bank, EnumeratingChanceSource.withFixedChoices([]));
    assert.equal(rescue.state.activeDecisionKind, "missions.chooseTarget");
    const releases = buildLegalActionSpace(projectSimStateForSide(rescue.state, "insurgent", rules), rules).enumerate();
    assert.deepEqual(releases.map(a => a.data?.["operativeIds"]), [["a"], ["b"]]);
    const pairChoices = buildLegalActionSpace(obs, rules, { kind: "missions.chooseTarget",
      context: { targetKind: "prisoner", requiredCount: 2, eligibleTargetIds: ["a", "b", "c"] } });
    assert.deepEqual(pairChoices.enumerate().map(a => a.data?.["operativeIds"]), [["a", "b"], ["a", "c"], ["b", "c"]]);
    const freed = step(rescue.state, releases[1]!, EnumeratingChanceSource.withFixedChoices([]));
    assert.equal(freed.state.environs["env_01"]!.hasInsurgentCamp, true);
    assert.deepEqual(freed.events.find(e => e.kind === "prisoners.freed")?.data["operativeIds"], ["b"]);
    assert.deepEqual(freed.state.environs["env_01"]!.operatives.slice(1).map(o => [o.lane, o.guardedById, o.detected]),
      [["mission_stack", null, true], ["prisoner", "guard", false], ["prisoner", "op_ins_01", false],
        ["military_stack", null, false]]);
    const result = step(sim, bank, EnumeratingChanceSource.withFixedChoices([4]));
    const env = result.state.environs["env_01"]!;
    assert.deepEqual(env.operatives.map(op => op.id), ["op_ins_01", "op_ins_06"]);
    assert.equal(env.operatives[1]!.detected, true);
    assert.equal(env.missionGroups.length, 0);
    assert.deepEqual(result.state.reserveOperatives?.map(op => op.id),
      ["op_ins_02", "op_ins_03", "op_ins_04", "op_ins_05", "op_heg_04"]);
    assert.equal(sim.reserveOperatives?.length, 6);
    assert.equal(step<typeof sim>({ ...sim, reserveOperatives: sim.reserveOperatives!.filter(op => op.role === "hegemony") },
      bank, EnumeratingChanceSource.withFixedChoices([])).state.environs["env_01"]!.operatives.length, 1);
  });

  it("retains the designated assassination target and resolves sentry fallback before letters", () => {
    const loaded = loadCampaignPackFromDir(path.resolve("examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const { host } = createStarSystemSession(loaded.value, "scn_flashpoint", "target");
    const { catalog } = host.getRoleView("insurgent");
    assert.deepEqual(catalog.sentryFallbacks, loaded.value.galaxy.sentryFallbacks);
    const rules = { rulesHash: "target", ruleset: catalog.ruleset, catalog };
    const base = host.getObservedStateV2("insurgent");
    const obs: ObservedStateV2 = { ...base, activeTurnRole: "insurgent", phase: "mission",
      deckSummary: { drawPileCount: 1, discardPileCount: 0, resolvingCount: 0, reservedBonusCount: 0 },
      planets: base.planets.map(p => ({ ...p, actualController: "hegemony",
        environs: p.environs.map(e => ({ ...e, operatives: e.id !== "env_01" ? [] :
          ["actor", "other", "target"].map(id => ({ id, role: id === "actor" ? "insurgent" : "hegemony",
            lane: "mission_stack", environId: e.id, disabledThisPhase: false, wounds: 0, detected: true,
            actedThisTurn: false, transportId: null, guardedById: null, ownedPossessionIds: [], possessionCount: 0 })),
        })),
      })),
    };
    const assignment = { type: "missions.assign", data: { assignments: [{
      missionCode: "A", memberIds: ["actor"], environId: "env_01", targetOperativeId: "target",
    }] } };
    assert.ok(buildLegalActionSpace(obs, rules, { kind: "missions.assign", context: {} }).contains(assignment));
    const run = (card: string) => {
      const chance = EnumeratingChanceSource.withFixedChoices([]);
      const assigned = step(determinize(obs, rules, { actionDeckOrder: [card] },
        deriveDecisionRng("target", 1, 1)), assignment, chance).state;
      const targetFor = (role: "insurgent" | "hegemony") => projectSimStateForSide(assigned, role, rules)
        .planets.flatMap(p => p.environs).find(e => e.id === "env_01")!.missionGroups[0]!.targetOperativeId;
      assert.equal(targetFor("insurgent"), "target");
      assert.equal(targetFor("hegemony"), undefined);
      const area = assigned.environs["env_01"]!;
      const drawn = step<SimState>({ ...assigned, environs: { ...assigned.environs, [area.id]: {
        ...area, operatives: area.operatives.map(op => op.id === "target" ? { ...op,
          transportId: "shared", transportDamaged: true, ownedPossessionIds: ["weapon"], possessionCount: 1 } : op),
      } } }, { type: "missions.drawOrStop", data: { decision: "draw" } }, chance).state;
      assert.equal(drawn.activeDecisionKind, "item.respond");
      assert.equal(drawn.pendingMissionCard, card);
      return step(drawn, { type: "item.respond", data: { pass: true } }, chance).state;
    };
    const success = run("card_01");
    assert.ok(success.unavailablePossessionIds?.includes("weapon"));
    const recipient = success.environs["env_01"]!.operatives.find(op => op.id === "other")!;
    assert.equal(recipient.transportId, "shared");
    assert.equal(recipient.transportDamaged, true);
    assert.deepEqual(success.environs["env_01"]!.operatives.map(o => o.id), ["actor", "other"]);
    assert.equal(success.eliminatedOperativesByRole?.hegemony, (obs.eliminatedOperativesByRole?.hegemony ?? 0) + 1);
    const interrupted = run("card_02");
    assert.equal(interrupted.activeDecisionKind, "opcombat.posture");
    assert.equal(interrupted.operativeCombatContext?.["creatureId"], "cr_sentry_one");
    assert.equal(interrupted.environs["env_01"]!.operatives.length, 3);
  });

  it("resolves sandbox Action Card events before letters and places Coup markers at the loyalty limit", () => {
    const loaded = loadCampaignPackFromDir(path.resolve("examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const { catalog } = createStarSystemSession(loaded.value, "scn_flashpoint", "events").host.getRoleView("insurgent");
    const rules = makeRules("star_system", "disabled");
    const obs = makeObservedFixture("star_system", "disabled", "insurgent", 1);
    const card = catalog.actionCards!.find(c => c.id === "card_13")!;
    const sim = determinize({ ...obs, phase: "mission", activeTurnRole: "insurgent",
      deckSummary: { drawPileCount: 1, discardPileCount: 0, resolvingCount: 0, reservedBonusCount: 0 } },
      { ...rules, catalog: { ...rules.catalog, missions: catalog.missions, actionCards: [card] } },
      { actionDeckOrder: [card.id] }, deriveDecisionRng("card13", 1, 1));
    const env = sim.environs["env_1_a"]!;
    const planet = sim.planets[env.planetId]!;
    const setup = (code: "D" | "C" | "R", loyalty: number, camp = false): typeof sim => ({
      ...sim, planets: { [planet.id]: { ...planet, loyalty } },
      environs: { ...sim.environs, [env.id]: { ...env, missionGroups: [{
        id: "group", role: "insurgent", missionCode: code, memberIds: camp ? [] : ["op"],
        isCamp: camp, environId: env.id, accumulatedLetters: code === "C" ? 1 : 0, aborted: false,
      }], operatives: [{ id: "op", role: "insurgent", environId: env.id, lane: "mission_stack",
        wounds: 0, detected: false, actedThisTurn: false, disabledThisPhase: false, ownedPossessionIds: [],
        possessionCount: 0, transportId: null, guardedById: null }] } },
      missionDraw: { environId: env.id, drawCount: 0, drawLimit: 2 },
    });
    const chance = EnumeratingChanceSource.withFixedChoices([]);
    const draw = { type: "missions.drawOrStop", data: { decision: "draw" } };
    for (const sameCardLoyaltyAndRebellion of ["strictly_subsequent_draw", "same_card_allowed"] as const) {
      const result = step<SimState>({ ...setup("R", 0),
        ruleset: { ...rules.ruleset, corrections: { ...rules.ruleset.corrections, sameCardLoyaltyAndRebellion } },
        actionCardLettersById: { [card.id]: { urban: ["R"], wild: [], special: [] } },
        cardEvents: [{ ...card, urban: { ...card.urban, event: { ...card.urban.event, tags: [], onlyIfMissionCodesActive: ["R"],
          effects: [{ kind: "set_loyalty", level: -2, allowTriggerRebellion: false }] } } }],
      }, draw, chance);
      assert.equal(result.state.planets[planet.id]!.loyalty, -2);
      assert.equal(result.events.some(e => e.kind === "mission.letter_ignored_loyalty"),
        sameCardLoyaltyAndRebellion === "strictly_subsequent_draw");
    }
    const counter = catalog.possessions.find(p => p.modes.some(m => m.id === "mode_protocol_abort"))!;
    const itemRules = { ...rules, catalog: { ...rules.catalog, missions: catalog.missions,
      actionCards: [card], possessions: [counter] } };
    const prior = setup("D", 0);
    const prompt: ObservedStateV2 = { ...projectSimStateForSide({ ...prior, environs: { ...prior.environs,
      [env.id]: { ...prior.environs[env.id]!, operatives: prior.environs[env.id]!.operatives.map(op =>
        ({ ...op, ownedPossessionIds: [counter.id], possessionCount: 1 })) },
    } }, "insurgent", itemRules), activeDecisionKind: "item.respond", hasActiveDecision: true,
      itemResponseContext: { trigger: "on_action_card_drawn", eventTags: ["abort_diplomacy"], environId: env.id },
      missionDraw: { environId: env.id, drawCount: 1, drawLimit: 2 },
      deckSummary: { drawPileCount: 0, discardPileCount: 0, resolvingCount: 1, reservedBonusCount: 0 } };
    const responses = buildLegalActionSpace(prompt, itemRules).enumerate();
    const history = ["event:" + card.urban.event.id, "conflict:weather", "block_creatures"];
    const seen = determinize({ ...prompt, missionEventHistory: history }, itemRules, {},
      deriveDecisionRng("seen-event", 1, 1));
    assert.deepEqual(projectSimStateForSide(seen, "insurgent", itemRules).missionEventHistory, history);
    assert.deepEqual(projectSimStateForSide(seen, "hegemony", itemRules).missionEventHistory, []);
    const skipped = step(seen, { type: "item.respond", data: { pass: true } }, chance);
    assert.ok(!skipped.events.some(e => e.kind === "mission.event"));
    const suspended = determinize(prompt, itemRules, {}, deriveDecisionRng("item-event", 1, 1));
    const blocked = step(suspended, responses.find(a => a.data?.["modeId"] === "mode_protocol_abort")!, chance);
    assert.equal(blocked.state.phase, "mission");
    assert.equal(blocked.state.planets[planet.id]!.loyalty, 0);
    assert.equal(blocked.state.environs[env.id]!.missionGroups[0]!.accumulatedLetters, 1);
    assert.equal(blocked.state.deck?.resolvingCount, 0);
    assert.equal(blocked.state.missionDraw?.drawCount, 1);
    const stun = catalog.possessions.find(p => p.modes.some(m => m.id === "mode_disruptor_stun"))!;
    const holder = suspended.environs[env.id]!.operatives[0]!;
    const activated = step<typeof suspended>({ ...suspended, possessions: [stun], pendingMissionCard: null,
      itemResponseContext: { environId: env.id, triggerKey: "combat:round_gt_1", round: 2 },
      environs: { ...suspended.environs, [env.id]: { ...suspended.environs[env.id]!, operatives: [
        { ...holder, ownedPossessionIds: [stun.id] }, { ...holder, id: "enemy", role: "hegemony", detected: true },
      ] } } }, { type: "item.respond", data: { possessionId: stun.id, modeId: "mode_disruptor_stun" } },
    EnumeratingChanceSource.withFixedChoices([5])).state;
    assert.equal(activated.environs[env.id]!.operatives[1]!.disabledThisPhase, true);
    assert.deepEqual(activated.environs[env.id]!.operatives[0]!.ownedPossessionIds, []);
    assert.equal(activated.activeDecisionKind, "opcombat.posture");
    const passed = step(suspended, responses.find(a => a.data?.["pass"])!, chance);
    assert.equal(passed.state.planets[planet.id]!.loyalty, 1);
    assert.ok(passed.events.some(e => e.kind === "mission.aborted"));
    const offered = step(setup("D", 0), draw, chance);
    assert.equal(offered.state.activeDecisionKind, "item.respond");
    assert.equal(offered.state.itemResponseContext?.["triggerKey"], "event:abort_diplomacy");
    assert.equal(offered.state.deck?.resolvingCount, 1);
    assert.equal(offered.state.deck?.discardPileCount, 0);
    assert.equal(offered.state.planets[planet.id]!.loyalty, 0);
    const equippedDraw = step<SimState>({ ...prior, possessions: [counter], environs: {
      ...prior.environs, [env.id]: { ...prior.environs[env.id]!, operatives: [{ ...holder,
        ownedPossessionIds: [counter.id], possessionCount: 1 }] },
    } }, draw, chance).state;
    const equipment = buildLegalActionSpace(projectSimStateForSide(equippedDraw, "insurgent", itemRules), itemRules)
      .enumerate().find(a => a.data?.["modeId"] === "mode_protocol_abort");
    assert.ok(equipment);
    const protectedGroup = step(equippedDraw, equipment, chance).state;
    assert.equal(protectedGroup.environs[env.id]!.missionGroups[0]!.accumulatedLetters, 1);
    assert.equal(protectedGroup.deck?.discardPileCount, 1);
    assert.equal(protectedGroup.missionDraw?.drawCount, 1);
    assert.equal(protectedGroup.pendingMissionCard, null);
    const aborted = step(offered.state, { type: "item.respond", data: { pass: true, optOut: true } }, chance);
    assert.equal(aborted.state.deck?.resolvingCount, 0);
    assert.deepEqual(aborted.state.deck?.drawPile, [card.id]);
    assert.deepEqual(aborted.state.eventOptOuts, ["event:abort_diplomacy"]);
    const optedOut = step<SimState>({ ...prior, eventOptOuts: ["event:abort_diplomacy"] }, draw, chance);
    assert.ok(optedOut.events.some(e => e.kind === "mission.aborted"));
    assert.equal(aborted.state.planets[planet.id]!.loyalty, 1);
    assert.ok(aborted.events.some(e => e.kind === "mission.aborted"));
    assert.equal(aborted.state.environs[env.id]!.missionGroups.length, 0);
    const camp = step(setup("D", 0, true), draw, chance);
    assert.equal(camp.state.planets[planet.id]!.loyalty, 0);
    assert.equal(camp.state.environs[env.id]!.missionGroups[0]!.accumulatedLetters, 1);
    for (const loyalty of [0, -2]) {
      const bank = step(setup("C", loyalty), { type: "missions.bankOrContinue",
        data: { decision: "bank", groupId: "group" } }, chance);
      assert.equal(bank.state.planets[planet.id]!.coupMarker, true);
      assert.equal(bank.state.planets[planet.id]!.loyalty, Math.max(-2, loyalty - 1));
    }
    const ordered = setup("D", 0);
    const local = ordered.environs[env.id]!;
    const ordering: SimState = { ...ordered, activeDecisionKind: "missions.bonusOrder", hasActiveDecision: true,
      bonusOrderContext: { groupIds: ["d", "c"] },
      deck: { ...ordered.deck!, drawPile: ["coup", "diplomacy"] },
      actionCardLettersById: { coup: { urban: ["C"], wild: [], special: [] },
        diplomacy: { urban: ["D"], wild: [], special: [] } },
      missionDefsByKey: {
        "insurgent:C": { ...ordered.missionDefsByKey!["insurgent:C"]!,
          bonusDrawFormula: { terms: [{ kind: "constant", value: 1 }] } },
        "insurgent:D": { ...ordered.missionDefsByKey!["insurgent:D"]!,
          bonusDrawFormula: { terms: [{ kind: "actor_relative_loyalty", coefficient: 1 }] } },
      },
      environs: { ...ordered.environs, [env.id]: { ...local, missionGroups: [
        { ...local.missionGroups[0]!, id: "d" }, { ...local.missionGroups[0]!, id: "c", missionCode: "C" },
      ] } } };
    const funded: SimState = { ...ordering, possessions: catalog.possessions,
      environs: { ...ordering.environs, [env.id]: { ...local,
        missionGroups: [{ ...local.missionGroups[0]!, declaredPossessionIds: ["valuables_cache"] }],
        operatives: [{ ...local.operatives[0]!, ownedPossessionIds: ["valuables_cache"], possessionCount: 1 }] } },
      deck: { ...ordering.deck!, drawPile: ["diplomacy", "diplomacy"] } };
    const declaration = (role: "insurgent" | "hegemony") => projectSimStateForSide(funded, role, rules)
      .planets[0]!.environs[0]!.missionGroups[0]!.declaredPossessionIds;
    assert.deepEqual(declaration("insurgent"), ["valuables_cache"]);
    assert.equal(declaration("hegemony"), undefined);
    const penalty = step<SimState>({ ...funded, missionDefsByKey: {
      "insurgent:D": { ...funded.missionDefsByKey!["insurgent:D"]!,
        bonusDrawFormula: { terms: [{ kind: "constant", value: -4 }] } },
    } }, { type: "missions.bonusOrder", data: { groupIds: ["group"] } }, chance);
    assert.equal(penalty.state.planets[planet.id]!.loyalty, funded.planets[planet.id]!.loyalty);
    assert.equal(penalty.state.deck?.drawPile.length, 2);
    const oneCard = step<SimState>({ ...funded, deck: { ...funded.deck!, drawPile: ["diplomacy"],
      outsideDrawPile: [], discardPileCount: 0 } },
      { type: "missions.bonusOrder", data: { groupIds: ["group"] } }, chance);
    assert.equal(oneCard.state.planets[planet.id]!.loyalty, -1);
    const refill = step<SimState>({ ...funded, deck: { ...funded.deck!, drawPile: ["diplomacy"],
      outsideDrawPile: ["diplomacy"], discardPileCount: 1 } },
      { type: "missions.bonusOrder", data: { groupIds: ["group"] } }, chance);
    assert.equal(refill.state.planets[planet.id]!.loyalty, -2);
    const spent = step(funded, { type: "missions.bonusOrder", data: { groupIds: ["group"] } }, chance);
    assert.equal(spent.state.planets[planet.id]!.loyalty, -2);
    assert.deepEqual(spent.state.environs[env.id]!.operatives[0]!.ownedPossessionIds, []);
    const orders = buildLegalActionSpace(obs, rules, { kind: "missions.bonusOrder", context: ordering.bonusOrderContext! });
    const reversed = { type: "missions.bonusOrder", data: { groupIds: ["c", "d"] } };
    assert.ok(orders.contains(reversed));
    assert.equal(orders.enumerate().length, 2);
    assert.equal(step(ordering, orders.enumerate()[0]!, chance).state.planets[planet.id]!.loyalty, -1);
    assert.equal(step(ordering, reversed, chance).state.planets[planet.id]!.loyalty, -2);

    const failed = setup("D", 0);
    const area = failed.environs[env.id]!;
    const failure = (die: number, aborted = false) => step<SimState>({ ...failed, environs: {
      ...failed.environs, [env.id]: { ...area, missionGroups: [{ ...area.missionGroups[0]!, missionCode: "A", aborted }] },
    } }, { type: "missions.drawOrStop", data: { decision: "stop", environId: env.id } },
    EnumeratingChanceSource.withFixedChoices([die])).state.environs[env.id]!.operatives;
    assert.equal(failure(0)[0]?.lane, "mission_stack");
    assert.equal(failure(3)[0]?.lane, "prisoner");
    assert.equal(failure(5).length, 0);
    assert.equal(failure(5, true)[0]?.lane, "mission_stack");
    const hazard: SimState = { ...setup("D", 0), creatures: createTestCampaign().galaxy.creatures,
      sentryFallbacks: { one: "creature_noncombat", two: "sentry_1" },
      cardEvents: [{ ...card, urban: { ...card.urban, event: { ...card.urban.event, tags: [], effects: [{
        kind: "trigger_creature_encounter", fallbackDroneCount: 1, fallbackRequiresOpponentControl: false,
      }] } } }] };
    const encounter = (environType: string, creatureId: string) => step<SimState>({
      ...hazard, creatures: CREATURE_SOAK_FIXTURES, sentryFallbacks: { one: creatureId, two: "sentry_1" },
      operativeStatsById: { op: { combat: 5, intelligence: 2, endurance: 25 } },
      environs: { ...hazard.environs, [env.id]: { ...area, environType } },
    }, draw, chance).state;
    const behemoth = encounter("wild", "cr_armored_behemoth");
    assert.equal(behemoth.activeDecisionKind, "opcombat.posture");
    assert.notEqual(encounter("urban", "cr_armored_behemoth").activeDecisionKind, "opcombat.posture");
    const round = (state: SimState, number: number, loss: number) => step<SimState>({
      ...state, operativeCombatContext: { ...state.operativeCombatContext,
        round: number, attackerLoss: loss, requiredWounds: 0, targetOperativeIds: ["op"] },
    }, { type: "opcombat.allocateWounds", data: { allocations: { op: 0 } } }, chance);
    const secondRound = round(behemoth, 2, 0);
    assert.equal(secondRound.state.activeDecisionKind, "item.respond");
    assert.equal(secondRound.state.environs[env.id]!.missionGroups[0]!.aborted, false);
    const finalRound = round(step(secondRound.state, { type: "item.respond", data: { pass: true } }, chance).state, 3, 0);
    assert.ok(finalRound.events.some(e => e.kind === "mission.aborted"));
    assert.equal(finalRound.state.pendingMissionCard, null);
    const victory = round(encounter("wild", "cr_swarm_grower"), 1, 4);
    assert.equal(victory.state.environs[env.id]!.missionGroups[0]!.bonusDrawDelta, 1);
    const randomHazard: SimState = { ...hazard,
      creatures: hazard.creatures!.map(c => ({ ...c, onEncounter: [
        { kind: "wound_operative", target: "mission_group", wounds: 1, chooser: "random" },
      ] })),
      operativeStatsById: { op: { combat: 1, intelligence: 1, endurance: 1 },
        hardy: { combat: 1, intelligence: 1, endurance: 5 } },
      environs: { ...hazard.environs, [env.id]: { ...area,
        operatives: [...area.operatives, { ...area.operatives[0]!, id: "hardy" }],
        missionGroups: [{ ...area.missionGroups[0]!, memberIds: ["missing", "op", "hardy"] }],
      } },
    };
    const wounded = (index: number) => step(randomHazard, draw, EnumeratingChanceSource.withFixedChoices([index]))
      .state.environs[env.id]!.operatives.map(o => [o.id, o.wounds]);
    assert.deepEqual(wounded(0), [["hardy", 0]]);
    assert.deepEqual(wounded(1), [["op", 0], ["hardy", 1]]);
    const cloud = step(hazard, draw, chance).state;
    assert.equal(cloud.environs[env.id]!.operatives[0]!.wounds, 1);
    assert.equal(cloud.environs[env.id]!.missionGroups[0]!.accumulatedLetters, 1);
    assert.deepEqual(cloud.oncePerGameCreaturesUsed, ["creature_noncombat"]);
    assert.equal(step<SimState>({ ...hazard, oncePerGameCreaturesUsed: ["creature_noncombat"] }, draw, chance)
      .state.environs[env.id]!.operatives[0]!.wounds, 0);
    const defended = setup("D", 0);
    const defendedArea = defended.environs[env.id]!;
    const member = defendedArea.operatives[0]!;
    const storm = CREATURE_SOAK_FIXTURES.find(c => c.id === "cr_hazard_storm")!;
    const hazardArea = { ...defendedArea, operatives: [{ ...member, transportId: "ship" }] };
    const damaged = applyMissionEffects<SimState>(defended, hazardArea, defendedArea.missionGroups[0]!,
      storm.onEncounter!, EnumeratingChanceSource.withFixedChoices([]), [], step);
    assert.equal(damaged.environs[env.id]!.operatives[0]!.transportDamaged, true);
    const repeated = applyMissionEffects(damaged, damaged.environs[env.id]!, defendedArea.missionGroups[0]!,
      storm.onEncounter!, EnumeratingChanceSource.withFixedChoices([]), [], step);
    assert.equal(repeated.environs[env.id]!.operatives[0]!.transportId, null);
    const destroyed = applyMissionEffects<SimState>(defended, hazardArea, defendedArea.missionGroups[0]!,
      [{ kind: "damage_transport", target: "mission_group_transport", severity: "destroyed" }],
      EnumeratingChanceSource.withFixedChoices([]), [], step);
    assert.equal(destroyed.environs[env.id]!.operatives[0]!.transportId, null);
    const enemy = { ...member, role: "hegemony" as const, id: "enemy" };
    const both: SimState = { ...defended, environs: { ...defended.environs, [env.id]: {
      ...defendedArea, operatives: [member, enemy] } }, cardEvents: [{ ...card, urban: {
        ...card.urban, event: { ...card.urban.event, tags: [], effects: [{ kind: "found_attack", attackers: "non_phasing_choice" }] },
      } }] };
    const secondArea = sim.environs["env_1_b"]!;
    const intelPrompt = step<SimState>({ ...both, activeTurnRole: "hegemony", environs: { ...both.environs,
      [env.id]: { ...defendedArea, operatives: [
        { ...member, ownedPossessionIds: ["valuables_cache"], possessionCount: 1, detected: false }, enemy],
        missionGroups: [{ ...defendedArea.missionGroups[0]!, role: "hegemony", memberIds: [enemy.id],
          missionCode: "I", accumulatedLetters: 1 }] },
    } }, { type: "missions.bankOrContinue", data: { decision: "bank", groupId: "group" } }, chance).state;
    assert.equal(intelPrompt.activeDecisionKind, "item.respond");
    assert.equal(intelPrompt.activeDecisionOwnerRole, "insurgent");
    assert.equal(intelPrompt.environs[env.id]!.operatives[0]!.detected, false);
    const intelActions = buildLegalActionSpace(projectSimStateForSide(intelPrompt, "insurgent", rules), rules).enumerate();
    assert.equal(intelActions.length, 2);
    for (const response of intelActions) {
      const result = step(intelPrompt, response, chance).state;
      assert.equal(result.environs[env.id]!.operatives[0]!.detected, !!response.data?.["pass"]);
      assert.notEqual(result.activeDecisionKind, "item.respond");
    }
    const intel = step<SimState>({ ...both, environs: { ...both.environs,
      [env.id]: { ...both.environs[env.id]!, missionGroups: [{ ...defendedArea.missionGroups[0]!,
        missionCode: "I", accumulatedLetters: 1 }] },
      [secondArea.id]: { ...secondArea, operatives: [{ ...enemy, id: "elsewhere", environId: secondArea.id },
        { ...enemy, id: "guard", lane: "military_stack", environId: secondArea.id }] },
    } }, { type: "missions.bankOrContinue", data: { decision: "bank", groupId: "group" } }, chance).state;
    assert.equal(intel.environs[env.id]!.operatives[1]!.detected, true);
    assert.deepEqual(intel.environs[secondArea.id]!.operatives.map(o => o.detected), [true, false]);
    const visible = (turn: number) => projectSimStateForSide({ ...intel, turn }, "insurgent", rules)
      .planets[0]!.environs[0]!.military.filter(m => m.role === "hegemony").map(m => m.kind);
    assert.deepEqual(visible(intel.turn), ["revealed_unit", "revealed_unit"]);
    assert.deepEqual(visible(intel.turn + 1), ["concealed_stack"]);
    const projectedIntel = projectSimStateForSide(intel, "insurgent", rules);
    const restoredIntel = determinize(projectedIntel, rules, {}, deriveDecisionRng("temporary", 1, 1));
    const laterIntel = projectSimStateForSide({ ...restoredIntel, turn: intel.turn + 1 }, "insurgent", rules);
    assert.deepEqual(laterIntel.planets[0]!.environs[0]!.military.filter(m => m.role === "hegemony")
      .map(m => m.kind), ["concealed_stack"]);
    const raid = catalog.actionCards!.find(c => c.id === "card_26")!;
    const raidState: SimState = { ...both, cardEvents: [raid], actionCardLettersById: {
      [raid.id]: { urban: ["I"], wild: [], special: [] } }, deck: { ...both.deck!, drawPile: [raid.id] } };
    const decision = step(raidState, draw, chance).state;
    assert.equal(decision.activeDecisionKind, "event.chooseOption");
    assert.equal(decision.activeDecisionOwnerRole, "hegemony");
    assert.equal(decision.planets[planet.id]!.pdbStatus, "up");
    const options = buildLegalActionSpace(projectSimStateForSide(decision, "hegemony", rules), rules).enumerate();
    assert.equal(options.length, 2);
    for (const option of options) {
      const acted = step(decision, option, chance).state;
      const base = option.data?.["optionId"] === "base_down";
      assert.equal(acted.planets[planet.id]!.pdbStatus, base ? "down" : "up");
      assert.deepEqual(acted.environs[env.id]!.unitIds, env.unitIds);
      assert.equal(acted.missionDraw?.drawCount, 1);
      if (base) {
        assert.equal(acted.pendingEffectChoice, null);
        continue;
      }
      assert.equal(acted.activeDecisionKind, "missions.chooseTarget");
      assert.equal(acted.activeDecisionOwnerRole, "hegemony");
      assert.equal(projectSimStateForSide(acted, "insurgent", rules).optionContext, null);
      const targets = buildLegalActionSpace(projectSimStateForSide(acted, "hegemony", rules), rules).enumerate();
      assert.equal(targets.length, 2);
      for (const target of targets) {
        const resolved = step(acted, target, chance).state;
        assert.deepEqual(resolved.environs[env.id]!.unitIds, env.unitIds.filter(id => id !== target.data?.["targetId"]));
        assert.equal(resolved.missionDraw?.drawCount, 1);
        assert.equal(resolved.pendingEffectChoice, null);
      }
    }
    const surgeRaid = step<SimState>({ ...both, cardEvents: [{ ...card, urban: { ...card.urban,
      event: { ...card.urban.event, tags: [], effects: [
        { kind: "eliminate_enemy_units", maxUnits: 1, targetScope: "environ", chooser: "phasing" },
        { kind: "record_popular_surge" },
      ] } } }] }, draw, chance).state;
    assert.equal(surgeRaid.activeDecisionOwnerRole, "insurgent");
    assert.equal(surgeRaid.planets[planet.id]!.popularSurgeEnvironId, null);
    const surged = step(surgeRaid, { type: "missions.chooseTarget", data: { targetId: env.unitIds[1] } }, chance).state;
    assert.equal(surged.planets[planet.id]!.popularSurgeEnvironId, env.id);
    assert.equal(surged.environs[env.id]!.missionGroups[0]!.accumulatedLetters, 1);
    assert.equal(surged.missionDraw?.drawCount, 1);
    assert.equal(surged.activeDecisionKind, "missions.bankOrContinue");
    const ended = step(surged, { type: "missions.bankOrContinue", data: { decision: "bank" } }, chance).state;
    assert.equal(ended.phase, "turn_end_heal");
    assert.equal(ended.planets[planet.id]!.popularSurgeEnvironId, null);
    assert.equal(surged.planets[planet.id]!.popularSurgeEnvironId, env.id);
    const equipped = { ...member, transportId: "exclusive", ownedPossessionIds: ["personal_shield"], possessionCount: 1 };
    const fatal = applyMissionEffects<SimState>({ ...both, transports: [{ ...catalog.transports[0]!,
      id: "exclusive", exclusivePilotId: member.id }] }, { ...defendedArea, operatives: [equipped, enemy] },
      defendedArea.missionGroups[0]!, [{ kind: "kill_operatives", scope: "mission_group", count: "all", chooser: "phasing" }],
      chance, [], step);
    assert.ok(fatal.unavailablePossessionIds?.includes("personal_shield"));
    assert.deepEqual(fatal.transports, []);
    assert.deepEqual(fatal.environs[env.id]!.operatives.map(o => o.id), ["enemy"]);
    const captured = applyMissionEffects<SimState>({ ...both, transports: [{ ...catalog.transports[0]!,
      id: "exclusive", exclusivePilotId: member.id }] }, { ...defendedArea, operatives: [equipped, enemy] },
      defendedArea.missionGroups[0]!, [{ kind: "capture_mission_group", requireEnemyPresenceInEnviron: true }],
      chance, [], step);
    const captive = captured.environs[env.id]!.operatives[0]!;
    assert.equal(captive.lane, "prisoner");
    assert.equal(captive.guardedById, "enemy");
    assert.equal(captive.transportId, null);
    assert.deepEqual(captive.ownedPossessionIds, []);
    assert.equal(captive.possessionCount, 0);
    assert.ok(captured.unavailablePossessionIds?.includes("personal_shield"));
    assert.deepEqual(captured.transports, []);
    const force = step(both, draw, chance).state;
    assert.equal(force.activeDecisionKind, "event.chooseForce");
    assert.equal(force.activeDecisionOwnerRole, "hegemony");
    const forces = buildLegalActionSpace(projectSimStateForSide(force, "hegemony", rules), rules).enumerate();
    assert.equal(forces.length, 2);
    for (const action of forces) {
      const attack = step(force, action, chance).state;
      assert.equal(attack.activeDecisionKind, "opcombat.engage");
      assert.equal(attack.operativeCombatContext?.["source"], action.data?.["force"]);
      assert.deepEqual(attack.operativeCombatContext?.["defenderIds"], ["op"]);
      assert.equal(attack.pendingMissionCard, card.id);
      if (action.data?.["force"] === "operatives") assert.deepEqual(attack.operativeCombatContext?.["attackerIds"], ["enemy"]);
    }
    const searchArea = { ...defendedArea, size: 1, operatives: [member, { ...member, id: "other" }],
      missionGroups: [{ ...defendedArea.missionGroups[0]!, searchedThisPhase: true },
        { ...defendedArea.missionGroups[0]!, id: "fresh", memberIds: ["other"] }] };
    for (const lane of ["mission_stack", "military_stack"] as const) {
      const result = applyMissionEffects<SimState>({ ...both, operativeStatsById: {
        enemy: { leadership: 1, combat: 1, intelligence: 1, endurance: 4 } } },
        { ...defendedArea, operatives: [member, { ...enemy, lane }] }, defendedArea.missionGroups[0]!,
        [{ kind: "conditional", when: { kind: "enemy_leader_with_military", scope: "environ" },
          then: [{ kind: "set_loyalty", level: -2, allowTriggerRebellion: false }] }], chance, [], step);
      assert.equal(result.planets[planet.id]!.loyalty, lane === "military_stack" ? -2 : 0);
    }
    const gate = (useEffective: boolean) => applyMissionEffects<SimState>({ ...defended,
      operativeStatsById: { [member.id]: { combat: 3, intelligence: 1, endurance: 4 } } },
      { ...searchArea, operatives: [{ ...member, wounds: 1 }] }, searchArea.missionGroups[0]!,
      [{ kind: "conditional", when: { kind: "group_any_min_stat", stat: "combat", min: 3, useEffective },
        then: [{ kind: "set_loyalty", level: -2, allowTriggerRebellion: false }] }], chance, [], step);
    assert.equal(gate(false).planets[planet.id]!.loyalty, -2);
    assert.equal(gate(true).planets[planet.id]!.loyalty, defended.planets[planet.id]!.loyalty);
    const party = { ...searchArea, operatives: [...searchArea.operatives, { ...member, id: "third" }],
      missionGroups: [{ ...searchArea.missionGroups[0]!, memberIds: ["op", "other", "third"] }] };
    const kill = (chooser: "random" | "non_phasing") => applyMissionEffects<SimState>(
      defended, party, party.missionGroups[0]!, [
        { kind: "kill_operatives", scope: "mission_group", count: 2, chooser },
        { kind: "set_loyalty", level: -2, allowTriggerRebellion: false },
      ], EnumeratingChanceSource.withFixedChoices([2, 1]), [], step, card.id);
    const choice = kill("non_phasing");
    assert.equal(choice.activeDecisionOwnerRole, "hegemony");
    assert.equal(choice.planets[planet.id]!.loyalty, 0);
    const killOptions = buildLegalActionSpace(projectSimStateForSide(choice, "hegemony", rules), rules).enumerate();
    assert.equal(killOptions.length, 3);
    const chosen = step(choice, { type: "missions.chooseTarget", data: { operativeIds: ["other", "third"] } }, chance).state;
    assert.deepEqual(chosen.environs[env.id]!.operatives.map(o => o.id), ["op"]);
    assert.equal(chosen.planets[planet.id]!.loyalty, -2);
    assert.deepEqual(kill("random").environs[env.id]!.operatives.map(o => o.id), ["op"]);
    const wound = applyMissionEffects<SimState>(defended, searchArea, searchArea.missionGroups[0]!, [
      { kind: "wound_operative", target: "any_mission_operative_in_environ", wounds: 1, chooser: "non_phasing" },
      { kind: "set_loyalty", level: -2, allowTriggerRebellion: false },
    ], chance, [], step, card.id);
    assert.equal(wound.activeDecisionOwnerRole, "hegemony");
    assert.equal(wound.activeDecisionKind, "missions.chooseTarget");
    assert.equal(wound.planets[planet.id]!.loyalty, 0);
    const injured = step(wound, { type: "missions.chooseTarget", data: { targetId: "other" } }, chance).state;
    assert.deepEqual(injured.environs[env.id]!.operatives.map(op => op.wounds), [0, 1]);
    assert.equal(injured.planets[planet.id]!.loyalty, -2);
    const searchDeclaration = applyMissionEffects<SimState>({ ...defended, units: Object.fromEntries(Object.entries(defended.units)
      .map(([id, unit]) => [id, { ...unit, environCombat: 23 }])) }, searchArea, searchArea.missionGroups[0]!,
      [{ kind: "trigger_search", onlyUnsearchedGroup: true, allowTwoSearches: true }], chance, [], step, card.id);
    assert.equal(searchDeclaration.activeDecisionKind, "search.declare");
    const pendingSearch = step(searchDeclaration, { type: "search.declare", data: { searchType: "military" } }, chance).state;
    assert.equal(pendingSearch.activeDecisionKind, "search.respond");
    assert.equal(pendingSearch.searchResponseContext?.["targetGroupId"], "fresh");
    assert.equal(pendingSearch.pendingMissionCard, card.id);
    const answer = { type: "search.respond", data: { declaredItemIds: [] } };
    const missed = step<SimState>({ ...pendingSearch, searchResponseContext: {
      ...pendingSearch.searchResponseContext, searchValue: 0, hidingValue: 50 } }, answer, chance).state;
    assert.equal(missed.pendingMissionCard, null);
    const searched = step(pendingSearch, answer, chance).state;
    assert.equal(searched.activeDecisionKind, "opcombat.engage");
    assert.deepEqual(searched.operativeCombatContext?.["defenderIds"], ["other"]);
    assert.equal(searched.environs[env.id]!.missionGroups[1]!.searchedThisPhase, true);
    const two = applyMissionEffects<SimState>(defended, { ...searchArea,
      operatives: [...searchArea.operatives, enemy] }, searchArea.missionGroups[0]!,
      [{ kind: "trigger_search", onlyUnsearchedGroup: true, allowTwoSearches: true }], chance, [], step, card.id);
    const attempts = buildLegalActionSpace(projectSimStateForSide(two, "hegemony", rules), rules).enumerate();
    assert.ok(attempts.some(a => a.data?.["searchType"] === "military"));
    const first = step(two, attempts.find(a => a.data?.["searchType"] === "operative")!, chance).state;
    const follow = step<SimState>({ ...first, searchResponseContext: { ...first.searchResponseContext,
      searchValue: 0, hidingValue: 50 } }, answer, chance).state;
    assert.equal(follow.activeDecisionKind, "search.declare");
    assert.deepEqual(follow.searchResponseContext?.["remainingSearchTypes"], ["military"]);
    assert.equal(follow.searchResponseContext?.["targetGroupId"], "fresh");
    assert.equal(follow.pendingMissionCard, card.id);
    const found = step<SimState>({ ...first, searchResponseContext: { ...first.searchResponseContext,
      searchValue: 23, hidingValue: 1 } }, answer, chance).state;
    assert.equal(found.activeDecisionKind, "opcombat.engage");
    const afterFirstSearch = step(found, { type: "opcombat.engage", data: { pass: true } }, chance).state;
    assert.equal(afterFirstSearch.activeDecisionKind, "search.declare");
    assert.deepEqual(afterFirstSearch.searchResponseContext?.["remainingSearchTypes"], ["military"]);
    const declined = step(follow, { type: "search.declare", data: { pass: true } }, chance).state;
    assert.equal(declined.pendingMissionCard, null);
    const coup = setup("C", 0);
    const camps: SimState = { ...coup, environs: Object.fromEntries(Object.entries(coup.environs)
      .map(([id, e]) => [id, { ...e, hasInsurgentCamp: true }])) };
    const afterCoup = step(camps, { type: "missions.bankOrContinue", data: { decision: "bank", groupId: "group" } }, chance).state;
    const afterEvent = applyMissionEffects(camps, camps.environs[env.id]!, defendedArea.missionGroups[0]!,
      [{ kind: "set_loyalty", level: -2, allowTriggerRebellion: false }], chance, [], step);
    for (const result of [afterCoup, afterEvent]) {
      assert.ok(planet.environIds.every(id => !result.environs[id]!.hasInsurgentCamp));
      assert.ok(planet.environIds.every(id => camps.environs[id]!.hasInsurgentCamp));
    }
    const replacement: SimState = { ...both, activeTurnRole: "hegemony", activeDecisionOwnerRole: "hegemony",
      phase: "turn_end_heal", hasActiveDecision: true, activeDecisionKind: "turn.replaceTransport",
      transports: catalog.transports, rewardContext: { eligibleOperativeIds: ["enemy"],
        replacementTransportIds: ["tr_heg_standard"] } };
    const choices = buildLegalActionSpace(projectSimStateForSide(replacement, "hegemony", rules), rules).enumerate();
    assert.equal(choices.length, 2);
    for (const action of choices) {
      const result = step(replacement, action, chance).state;
      assert.equal(result.phase, "interphase");
      assert.equal(result.environs[env.id]!.operatives[1]!.transportId, action.data?.["operativeId"] ? "tr_heg_standard" : null);
    }
    assert.equal(step<SimState>({ ...replacement, rewardContext: { replacementTransportIds: [] } }, choices[1]!, chance)
      .state.environs[env.id]!.operatives[1]!.transportId, null);
    const interrupted = step<typeof sim>({ ...setup("D", 0), cardEvents: [{ ...card, urban: {
      ...card.urban, event: { ...card.urban.event, tags: [], effects: [{ kind: "found_attack", attackers: "squad" }] },
    } }] }, draw, chance);
    assert.equal(interrupted.state.activeDecisionKind, "opcombat.engage");
    assert.equal(interrupted.state.activeDecisionOwnerRole, "hegemony");
    const attacks = buildLegalActionSpace(projectSimStateForSide(interrupted.state, "hegemony", rules), rules).enumerate();
    assert.deepEqual(attacks.map(a => a.data?.["objective"]), ["kill", "capture"]);
    const engagedSquad = step(interrupted.state, attacks[1]!, chance).state;
    assert.equal(engagedSquad.activeDecisionKind, "opcombat.posture");
    assert.equal(engagedSquad.operativeCombatContext?.["objective"], "capture");
    assert.equal(interrupted.state.environs[env.id]!.missionGroups[0]!.accumulatedLetters, 0);
    const live = projectSimStateForSide(engagedSquad, "insurgent", itemRules);
    assert.equal(live.missionDraw?.interruptedCardId, card.id);
    assert.equal(projectSimStateForSide(engagedSquad, "hegemony", itemRules).missionDraw, null);
    const restoredCombat = determinize({ ...live, deckSummary: {
      drawPileCount: 0, discardPileCount: 0, resolvingCount: 1, reservedBonusCount: 0,
    } }, itemRules, {}, deriveDecisionRng("live-combat", 1, 1));
    const afterCombat = step(restoredCombat, { type: "opcombat.posture", data: { breakOff: "all" } },
      EnumeratingChanceSource.withFixedChoices([0, 0, 0])).state;
    assert.equal(afterCombat.deck?.resolvingCount, 0);
    assert.equal(afterCombat.deck?.discardPileCount, 1);
    assert.equal(afterCombat.activeDecisionKind, "missions.bankOrContinue");
    assert.equal(afterCombat.environs[env.id]!.missionGroups[0]!.accumulatedLetters, 1);
    const resumed = step(engagedSquad, { type: "opcombat.posture", data: { breakOff: "all" } },
      EnumeratingChanceSource.withFixedChoices([0, 0, 0]));
    assert.equal(resumed.state.missionDraw?.drawCount, 1);
    assert.equal(resumed.state.environs[env.id]!.missionGroups[0]!.accumulatedLetters, 1);
  });

  it("establishes a camp now but permits its first mission only next turn", () => {
    const loaded = loadCampaignPackFromDir(path.resolve("examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const { catalog } = createStarSystemSession(loaded.value, "scn_flashpoint", "camp").host.getRoleView("insurgent");
    const rules = { ...makeRules("star_system", "disabled"), catalog };
    const obs = makeObservedFixture("star_system", "disabled", "insurgent", 1);
    const sim = determinize({ ...obs, phase: "mission", activeTurnRole: "insurgent" }, rules, {},
      deriveDecisionRng("camp", 1, 1));
    const area = sim.environs["env_1_a"]!;
    const guard = { ...sim.units["u_insurgent_1"]!, role: "hegemony" as const };
    const chance = EnumeratingChanceSource.withFixedChoices([]);
    const result = step<SimState>({ ...sim, units: { [guard.id]: guard }, environs: { ...sim.environs,
      [area.id]: { ...area, missionGroups: [{ id: "camp", role: "insurgent", missionCode: "B", memberIds: [],
        environId: area.id, accumulatedLetters: 1, isCamp: false, aborted: false }] } } },
      { type: "missions.drawOrStop", data: { environId: area.id, decision: "stop" } }, chance).state;
    assert.equal(result.environs[area.id]!.hasInsurgentCamp, true);
    assert.equal(result.environs[area.id]!.campUsableTurn, sim.turn + 1);
    for (const turn of [sim.turn, sim.turn + 1]) {
      const ready: SimState = { ...result, turn, phase: "mission", activeTurnRole: "insurgent",
        hasActiveDecision: true, activeDecisionKind: "missions.assign", activeDecisionOwnerRole: "insurgent" };
      const view = projectSimStateForSide(ready, "insurgent", rules);
      const offered = buildLegalActionSpace(view, rules).enumerate().some(a =>
        (a.data?.["assignments"] as { isCamp?: boolean }[])?.some(g => g.isCamp));
      assert.equal(offered, turn > sim.turn);
      const assigned = step(ready, { type: "missions.assign", data: { assignments: [
        { environId: area.id, isCamp: true, missionCode: "T" }] } }, chance).state;
      assert.equal(assigned.environs[area.id]!.missionGroups.some(g => g.isCamp), turn > sim.turn);
    }
  });

  it("subverts eligible troops, offers removal choices and withholds excess replacements", () => {
    const loaded = loadCampaignPackFromDir(path.resolve("examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const { catalog } = createStarSystemSession(loaded.value, "scn_flashpoint", "subvert").host.getRoleView("insurgent");
    const rules = { ...makeRules("star_system", "disabled"), catalog };
    const obs = makeObservedFixture("star_system", "disabled", "insurgent", 1);
    const sim = determinize({ ...obs, phase: "mission", activeTurnRole: "insurgent" }, rules, {},
      deriveDecisionRng("subvert", 1, 1));
    const area = sim.environs["env_1_a"]!;
    const chance = EnumeratingChanceSource.withFixedChoices([]);
    const bank = (letters: number, categories: string[], size = 4) => {
      const troops = categories.map((category, i) => {
        const tpl = catalog.units.find(t => t.category === category)!;
        return { ...sim.units["u_insurgent_1"]!, id: "u" + i, role: tpl.role, templateId: tpl.id };
      });
      return step<SimState>({ ...sim, units: Object.fromEntries(troops.map(u => [u.id, u])),
        pendingBankGroupIds: ["troops"], environs: { ...sim.environs, [area.id]: { ...area, size,
          environType: "urban", unitIds: troops.map(u => u.id), missionGroups: [{ id: "troops", role: "insurgent",
            missionCode: "T", memberIds: [], environId: area.id, accumulatedLetters: letters, isCamp: false, aborted: false }] } } },
        { type: "missions.bankOrContinue", data: { decision: "bank" } }, chance).state;
    };
    const single = bank(1, ["militia", "line"]);
    assert.equal(single.units["u0"], undefined);
    assert.ok(single.units["u1"]);
    const replacement = Object.values(single.units).find(u => u.role === "insurgent")!;
    assert.equal(replacement.environAffinity, "urban");
    assert.equal(catalog.units.find(t => t.id === replacement.templateId)?.category, "insurgent_garrison");
    const full = bank(1, ["militia", "insurgent_mobile"], 1);
    assert.equal(full.withheldRebels?.length, 1);
    assert.deepEqual(full.environs[area.id]!.unitIds, ["u1"]);
    assert.deepEqual(bank(1, ["line"]).environs[area.id]!.unitIds, ["u0"]);
    const pending = bank(2, ["militia", "militia", "patrol", "line"]);
    assert.equal(pending.activeDecisionOwnerRole, "hegemony");
    assert.equal(projectSimStateForSide(pending, "insurgent", rules).optionContext, null);
    const defending = projectSimStateForSide(pending, "hegemony", rules);
    assert.deepEqual(Object.keys(defending.optionContext!).sort(), ["environId", "options"]);
    const choices = buildLegalActionSpace(defending, rules).enumerate();
    assert.equal(choices.length, 3);
    const outcomes = choices.map(action => step(pending, action, chance).state);
    assert.deepEqual(outcomes.map(o => Object.keys(o.units).filter(id => /^u[0-9]/.test(id))),
      [["u2", "u3"], ["u0", "u1", "u3"], ["u0", "u1", "u2"]]);
    for (const outcome of outcomes) {
      assert.equal(outcome.environs[area.id]!.missionGroups.length, 0);
      const mobile = Object.values(outcome.units).find(u => u.role === "insurgent")!;
      assert.equal(catalog.units.find(t => t.id === mobile.templateId)?.category, "insurgent_mobile");
    }
  });

  it("applies the feasible sandbox Sabotage branch before mission cleanup", () => {
    const loaded = loadCampaignPackFromDir(path.resolve("examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const { catalog } = createStarSystemSession(loaded.value, "scn_flashpoint", "sabotage").host.getRoleView("insurgent");
    const rules = makeRules("star_system", "disabled");
    const obs = makeObservedFixture("star_system", "disabled", "insurgent", 1);
    const sim = determinize({ ...obs, phase: "mission", activeTurnRole: "insurgent" },
      { ...rules, catalog: { ...rules.catalog, missions: catalog.missions } }, {}, deriveDecisionRng("sab", 1, 1));
    const env = sim.environs["env_1_a"]!;
    const unit = { ...sim.units["u_insurgent_1"]!, role: "hegemony" as const };
    const other = { id: "other", role: "insurgent" as const, missionCode: "S" as const, memberIds: [],
      isCamp: false, environId: env.id, accumulatedLetters: 0, aborted: false };
    const choosing: SimState = { ...sim, hasActiveDecision: true, activeDecisionKind: "event.chooseOption",
      activeDecisionOwnerRole: "insurgent", optionContext: { environId: env.id, groupId: "sab",
        missionCode: "S", accumulatedLetters: 2, memberIds: [], remainingGroupIds: [],
        options: ["sabotage_any_unit", "sabotage_base_damage"] },
      units: { [unit.id]: unit }, environs: { ...sim.environs, [env.id]: { ...env, unitIds: [unit.id],
        missionGroups: [other] } }, missionDraw: { environId: env.id, drawCount: 1, drawLimit: 3 } };
    const targeting: SimState = { ...choosing, activeDecisionKind: "missions.chooseTarget",
      optionContext: { environId: env.id, groupId: "sab", eligibleTargetIds: [unit.id, "spare"], remainingGroupIds: [] },
      units: { ...choosing.units, spare: { ...unit, id: "spare" } }, environs: { ...choosing.environs,
        [env.id]: { ...choosing.environs[env.id]!, unitIds: [unit.id, "spare"] } } };
    const targets = buildLegalActionSpace(projectSimStateForSide(targeting, "insurgent", rules), rules).enumerate();
    assert.equal(targets.length, 2);
    const targetResult = step(targeting, targets.find(a => a.data?.["targetId"] === "spare")!,
      EnumeratingChanceSource.withFixedChoices([])).state;
    assert.equal(targetResult.phase, "mission");
    assert.ok(targetResult.units[unit.id]);
    assert.equal(targetResult.units["spare"], undefined);
    assert.deepEqual(targetResult.environs[env.id]!.missionGroups, [other]);
    const projected = projectSimStateForSide(choosing, "insurgent", rules);
    assert.deepEqual(projected.optionContext, choosing.optionContext);
    assert.equal(projectSimStateForSide(choosing, "hegemony", rules).optionContext, null);
    const options = buildLegalActionSpace(projected, rules).enumerate();
    assert.equal(options.length, 2);
    const chosen = step(choosing, options[1]!, EnumeratingChanceSource.withFixedChoices([])).state;
    assert.equal(chosen.planets[env.planetId]!.pdbStatus, "down");
    assert.equal(chosen.planets[env.planetId]!.pdbLevel, 0);
    assert.equal(chosen.phase, "mission");
    assert.deepEqual(chosen.environs[env.id]!.missionGroups, [other]);
    assert.ok(chosen.units[unit.id]);
    const outcomes = new EnumeratingChanceSource().enumerateBranches(chance =>
      applyMissionEffects(sim, { ...env, unitIds: [unit.id] }, other, [
        { kind: "choose_one", chooser: "random", onNoneFeasible: "skip", options: [
          { id: "up", effects: [{ kind: "set_loyalty", level: 1, allowTriggerRebellion: false }] },
          { id: "down", effects: [{ kind: "set_loyalty", level: -1, allowTriggerRebellion: false }] },
        ] },
      ], chance, [], step).planets[env.planetId]!.loyalty);
    assert.deepEqual(outcomes.map(o => [o.result, o.probability]), [[1, 0.5], [-1, 0.5]]);
    const eventState: SimState = { ...sim, units: { [unit.id]: sim.units[unit.id]! },
      planets: { ...sim.planets, [env.planetId]: { ...sim.planets[env.planetId]!, controlState: "hegemony_controlled" } },
      environs: { ...sim.environs, [env.id]: { ...env, unitIds: [unit.id] } } };
    const lowered = applyMissionEffects(eventState, eventState.environs[env.id]!, other,
      [{ kind: "set_pdb_status", owner: "opponent", status: "down" }], EnumeratingChanceSource.withFixedChoices([]), [], step);
    assert.equal(lowered.planets[env.planetId]!.actualController, "neither");
    const resolve = (military: boolean) => step({ ...sim,
      planets: { ...sim.planets, [env.planetId]: { ...sim.planets[env.planetId]!, controlState: "hegemony_controlled" } },
      units: military ? { [unit.id]: unit } : { [unit.id]: sim.units[unit.id]! },
      environs: { ...sim.environs, [env.id]: { ...env, unitIds: [unit.id],
        missionGroups: [{ id: "sab", role: "insurgent", missionCode: "S", memberIds: [],
          isCamp: false, environId: env.id, accumulatedLetters: 1, aborted: false }] } },
      missionDraw: { environId: env.id, drawCount: 0, drawLimit: 2 },
    }, { type: "missions.drawOrStop", data: { decision: "draw" } },
    new RngChanceSource(deriveDecisionRng("sab", 2, 1))).state;
    assert.equal(resolve(false).planets[env.planetId]!.pdbStatus, "down");
    assert.equal(resolve(false).planets[env.planetId]!.pdbLevel, 0);
    assert.equal(resolve(false).planets[env.planetId]!.actualController, "neither");
    const pending = resolve(true);
    assert.equal(pending.activeDecisionKind, "event.chooseOption");
    const hit = step(pending, { type: "event.chooseOption", data: { optionId: "sabotage_any_unit" } },
      EnumeratingChanceSource.withFixedChoices([])).state;
    assert.equal(hit.units[unit.id], undefined);
    assert.deepEqual(hit.environs[env.id]!.unitIds, []);
    assert.equal(hit.planets[env.planetId]!.pdbStatus, "up");
  });

  it("5069462622: reads taxScheduleSlot from catalog.provinces and filters Turn 2 taxation strictly to slot-1 province", () => {
    const baseRules = makeRules("galactic", "relocatable_extension");
    const rules: PublicRules = {
      ...baseRules,
      catalog: {
        ...baseRules.catalog,
        provinces: [
          { id: "prov_1", name: "Province 1", capitalPlanetId: "planet_1", taxScheduleSlot: 1, adjacentProvinceIds: ["prov_2"] },
          { id: "prov_2", name: "Province 2", capitalPlanetId: "planet_2", taxScheduleSlot: 2, adjacentProvinceIds: ["prov_1"] },
        ],
        systems: [
          {
            id: "sys_1",
            name: "Sys 1",
            provinceId: "prov_1",
            planets: [{ id: "planet_1", name: "P1", taxValue: 3, environs: [{ id: "env_1_a", name: "E1", environType: "urban", actionSection: "urban", size: 2, hidingCapacity: 2, searchModifier: 0 }] }],
          },
          {
            id: "sys_2",
            name: "Sys 2",
            provinceId: "prov_2",
            planets: [{ id: "planet_2", name: "P2", taxValue: 3, environs: [{ id: "env_2_a", name: "E2", environType: "urban", actionSection: "urban", size: 2, hidingCapacity: 2, searchModifier: 0 }] }],
          },
        ] as never,
      },
    };
    const obs: ObservedStateV2 = {
      ...makeObservedFixture("galactic", "relocatable_extension", "hegemony", 2),
      turn: 2,
      turnLimit: 20,
      phase: "resource_administration",
      activeTurnRole: "hegemony",
    };

    const sim = determinize(obs, rules, {}, deriveDecisionRng("province-slots", 1, 1));
    const taxed = step<typeof sim>({ ...sim, planets: { ...sim.planets,
      planet_1: { ...sim.planets["planet_1"]!, loyalty: 0, controlState: "hegemony_controlled" } },
      environs: Object.fromEntries(Object.entries(sim.environs).map(([id, e]) => [id, { ...e, hasInsurgentCamp: true }])),
    }, { type: "galactic.declareTaxation", data: { provinceId: "prov_1", taxRate: "full" } },
    EnumeratingChanceSource.withFixedChoices([])).state;
    assert.equal(taxed.planets["planet_1"]!.loyalty, -1);
    assert.equal(taxed.environs["env_1_a"]!.hasInsurgentCamp, false);
    assert.equal(taxed.environs["env_2_a"]!.hasInsurgentCamp, true);
    assert.equal(sim.planets["planet_1"]!.taxScheduleSlot, 1);
    assert.equal(sim.planets["planet_2"]!.taxScheduleSlot, 2);
    const actions = buildLegalActionSpace(obs, rules, { kind: "galactic.declareTaxation", context: {} }).enumerate();
    assert.ok(actions.length > 0);
    for (const act of actions) {
      assert.equal(act.data?.["provinceId"], "prov_1", "Turn 2 taxation must strictly target slot-1 province prov_1");
      const val = validateDeclareTaxation(
        {
          turn: 2,
          resourceAdminSubStage: "taxation",
          stage: "resource_administration",
          activeTurnRole: "hegemony",
          provinces: {
            prov_1: { id: "prov_1", capitalPlanetId: "planet_1", taxScheduleSlot: 1, taxedThisTurn: false, capitalLost: false },
            prov_2: { id: "prov_2", capitalPlanetId: "planet_2", taxScheduleSlot: 2, taxedThisTurn: false, capitalLost: false },
          },
          planets: {
            planet_1: { id: "planet_1", provinceId: "prov_1", controlState: "hegemony_controlled", actualController: "hegemony", politicalState: "active", loyalty: 1, taxValue: 3, isCentralGovernmentSeat: false, isProvincialCapital: true },
            planet_2: { id: "planet_2", provinceId: "prov_2", controlState: "hegemony_controlled", actualController: "hegemony", politicalState: "active", loyalty: 1, taxValue: 3, isCentralGovernmentSeat: false, isProvincialCapital: true },
          },
        } as unknown as GalacticState,
        {
          kind: "galactic.declareTaxation",
          provinceId: act.data!["provinceId"] as string,
          ratesByPlanetId: act.data!["ratesByPlanetId"] as Readonly<Record<string, "full" | "reduced" | "waived">>,
        },
      );
      assert.equal(val.valid, true, `validateDeclareTaxation rejected ${JSON.stringify(act.data)}: ${val.valid ? "ok" : val.reason}`);
    }
  });

  it("uses configured break-off thresholds in simulated operative combat", () => {
    const sim = { ...determinize(combatObservation("insurgent"), makeRules("star_system", "disabled"), {},
      deriveDecisionRng("break-off", 1, 1)), operativeStatsById: {
      ins: { combat: 3, intelligence: 2, endurance: 9 }, heg: { combat: 3, intelligence: 2, endurance: 9 } } };
    const disengages = (state: typeof sim) => step(state, { type: "opcombat.posture", data: { breakOff: "all" } },
      EnumeratingChanceSource.withFixedChoices([5, 0, 0])).events.some(e => e.kind === "opcombat.disengaged");
    assert.equal(disengages(sim), false);
    assert.equal(disengages({ ...sim, tableOverrides: { operativeBreakOff:
      Object.fromEntries(OPERATIVE_CRT_COLUMNS.map(column => ["active:" + column, 6])) } }), true);
  });

  it("expires round, encounter and phase modifiers and rechecks Endurance in rollouts", () => {
    const rules = makeRules("star_system", "disabled");
    const temporary = [
      { stat: "combat" as const, delta: 3, duration: "combat_round" as const },
      { stat: "endurance" as const, delta: 2, duration: "combat" as const },
      { stat: "intelligence" as const, delta: 1, duration: "phase" as const },
      { stat: "leadership" as const, delta: 1 },
    ];
    const durations = (state: SimState) => state.environs["env_1_a"]!.operatives.find(o => o.id === "ins")
      ?.statModifiers?.map(mod => mod.duration ?? "passive");
    const base = determinize(combatObservation("insurgent", { wounds: 2, statModifiers: temporary }), rules, {},
      deriveDecisionRng("expiry", 1, 1));
    assert.deepEqual(durations(base), ["combat_round", "combat", "phase", "passive"]);
    const hardy: SimState = { ...base, operativeStatsById: {
      ins: { combat: 9, intelligence: 2, endurance: 9 }, heg: { combat: 1, intelligence: 2, endurance: 9 } } };
    const round = step(hardy, { type: "opcombat.posture", data: { breakOff: "none" } },
      EnumeratingChanceSource.withFixedChoices([0, 0])).state;
    assert.equal(round.itemResponseContext?.["round"], 2);
    assert.deepEqual(durations(round), ["combat", "phase", "passive"]);

    const frail: SimState = { ...base, operativeStatsById: {
      ins: { combat: 9, intelligence: 2, endurance: 2 }, heg: { combat: 1, intelligence: 2, endurance: 9 } } };
    const finished = step(frail, { type: "opcombat.posture", data: { pass: true } },
      EnumeratingChanceSource.withFixedChoices([])).state;
    assert.equal(finished.operativeCombatContext, null);
    assert.equal(durations(finished), undefined);
    assert.equal(finished.eliminatedOperativesByRole?.insurgent, 1);

    const idle: SimState = { ...hardy, hasActiveDecision: false, activeDecisionKind: null, operativeCombatContext: null };
    const advanced = step(idle, { type: "advance_phase" }, EnumeratingChanceSource.withFixedChoices([])).state;
    assert.notEqual(advanced.phase, idle.phase);
    assert.deepEqual(durations(advanced), ["combat_round", "combat", "passive"]);

    const segment: SimState = { ...frail, environs: { ...frail.environs, env_1_a: { ...frail.environs["env_1_a"]!,
      operatives: frail.environs["env_1_a"]!.operatives.map(op => op.id !== "ins" ? op : { ...op, statModifiers: [{
        stat: "endurance" as const, delta: 2, duration: "until_next_same_segment" as const,
        expiresAtTurn: 3, expiresAtPhase: "search" }] }) } } };
    const lasting = ["phase", "until_next_same_segment"] as const;
    assert.equal(expireStatModifiers(segment, lasting, 2, "mission"), segment);
    assert.equal(expireStatModifiers(segment, lasting, 3, "movement"), segment);
    for (const [turn, phase] of [[3, "search"], [4, "movement"]] as const) {
      const expired = expireStatModifiers(segment, lasting, turn, phase);
      assert.equal(durations(expired), undefined);
      assert.equal(expired.eliminatedOperativesByRole?.insurgent, 1);
    }
  });

  it("assigns sampled hidden possessions to their simulated owners", () => {
    const base = makeRules("star_system", "disabled");
    const ruleset = { ...base.ruleset, visibility: { ...base.ruleset.visibility, possessionCountsVisible: true } };
    const rules: PublicRules = { ...base, ruleset,
      catalog: { ...base.catalog, ruleset, possessions: [{ id: "shield", modes: [] }] as never } };
    const obs = combatObservation("hegemony", { possessionCount: 1 });
    const holder = (state: { environs: SimState["environs"] }) =>
      state.environs["env_1_a"]!.operatives.find(o => o.role === "insurgent")!;
    const projected = (state: SimState, role: "insurgent" | "hegemony") => projectSimStateForSide(state, role, rules)
      .planets.flatMap(p => p.environs).flatMap(e => e.operatives).find(o => o.role === "insurgent")!;
    const sim = determinize(obs, rules, {}, deriveDecisionRng("holdings", 1, 1));
    assert.deepEqual(holder(sim).ownedPossessionIds, ["shield"]);
    assert.deepEqual(sim.unavailablePossessionIds, []);
    assert.deepEqual(projected(sim, "insurgent").ownedPossessionIds, ["shield"]);
    assert.equal(projected(sim, "hegemony").ownedPossessionIds, null);
    assert.equal(projected(sim, "hegemony").possessionCount, 1);
    const inDeck = determinize(obs, rules, { availablePossessionIds: ["shield"] }, deriveDecisionRng("holdings", 1, 1));
    assert.equal(holder(inDeck).ownedPossessionIds, null);
    const outOfDeck = determinize(obs, rules, { availablePossessionIds: [] }, deriveDecisionRng("holdings", 1, 1));
    assert.deepEqual(holder(outOfDeck).ownedPossessionIds, ["shield"]);
    assert.deepEqual(outOfDeck.unavailablePossessionIds, []);
  });

  it("reconciles prisoner custody when a mission environ is cleaned up", () => {
    const rules = makeRules("star_system", "disabled");
    const fixture = combatObservation("insurgent", {}, [
      { id: "captive", role: "insurgent", lane: "prisoner", detected: false, guardedById: "lost_guard" }]);
    const group = { id: "group", role: "insurgent" as const, environId: "env_1_a", missionCode: "G" as const,
      memberIds: ["ins"], isCamp: false, accumulatedLetters: 0, aborted: false };
    const obs: ObservedStateV2 = { ...fixture, phase: "mission", activeTurnRole: "insurgent", hasActiveDecision: false,
      activeDecisionKind: null, operativeCombatContext: null,
      planets: fixture.planets.map(p => ({ ...p, environs: p.environs.map(e =>
        e.id === "env_1_a" ? { ...e, missionGroups: [group] } : e) })) };
    const sim = determinize(obs, rules, {}, deriveDecisionRng("custody", 1, 1));
    const stop = { type: "missions.drawOrStop", data: { decision: "stop", environId: "env_1_a" } };
    const captive = (state: SimState) => state.environs["env_1_a"]!.operatives.find(o => o.id === "captive")!;
    const chance = EnumeratingChanceSource.withFixedChoices([]);

    // Hegemony still has forces in the environ, so its owner picks a new guard.
    const reassigned = step(sim, stop, chance).state;
    assert.equal(reassigned.activeDecisionKind, "custody.assignGuard");
    assert.equal(reassigned.activeDecisionOwnerRole, "hegemony");
    assert.equal(captive(reassigned).lane, "prisoner");

    // A guard redacted from the observation is a concealed unit that still holds the prisoner.
    const area = sim.environs["env_1_a"]!;
    const concealed = step<SimState>({ ...sim, environs: { ...sim.environs, env_1_a: { ...area,
      operatives: area.operatives.filter(op => op.role === "insurgent")
        .map(op => op.id === "captive" ? { ...op, guardedById: null } : op) } } }, stop, chance).state;
    assert.notEqual(concealed.phase, "mission");
    assert.equal(concealed.hasActiveDecision, false);
    assert.equal(captive(concealed).lane, "prisoner");

    const unguarded: SimState = { ...sim, environs: { ...sim.environs, env_1_a: { ...area,
      unitIds: area.unitIds.filter(id => sim.units[id]!.role === "insurgent"),
      operatives: area.operatives.filter(op => op.role === "insurgent") } } };
    const freed = step(unguarded, stop, chance);
    assert.notEqual(freed.state.phase, "mission");
    assert.equal(captive(freed.state).lane, "mission_stack");
    assert.equal(captive(freed.state).guardedById, null);
    assert.ok(freed.events.some(e => e.kind === "custody.prisoner_freed"));

    const elsewhere = unguarded.environs["env_1_b"]!;
    const remaining = step<SimState>({ ...unguarded, environs: { ...unguarded.environs, env_1_b: { ...elsewhere,
      operatives: [{ ...area.operatives.find(o => o.id === "ins")!, id: "other", environId: "env_1_b" }],
      missionGroups: [{ ...group, id: "second", environId: "env_1_b", memberIds: ["other"] }] } } }, stop, chance);
    assert.equal(remaining.state.phase, "mission");
    assert.equal(captive(remaining.state).lane, "mission_stack");
    assert.ok(remaining.events.some(e => e.kind === "custody.prisoner_freed"));
  });
});
