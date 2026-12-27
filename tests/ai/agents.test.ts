import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  ConcealedStackBeliefTracker,
  createAgentRng,
  deepFreeze,
  enumerateCandidateActions,
  enumerateCandidateActionsWithMeta,
  isDeepFrozen,
  nextAgentInt,
  RandomLegalAgent,
  restoreAgentRng,
  snapshotAgentRng,
  StarSystemHeuristicAgent,
} from "../../engine/ai/index.js";
import { canonicalStringify } from "../../engine/core/canonical.js";
import type { GameAction, Role, SeatClient } from "../../engine/core/client.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import type { ActionBuilder, LegalActionSet } from "../../engine/rules/legal/types.js";
import { createStarSystemSession } from "../../engine/rules/star-system.js";
import { computeSideBenchmarkSummary, runAiBenchmark, type PairingStats } from "../../scripts/benchmark-ai.js";
import { createSyntheticPublicCatalog, DECISION_FIXTURES } from "../fixtures/observed/index.js";
import {
  assertDeepFrozenTree,
  assertObservationNonInterference,
  assertTraceNonInterference,
  createTwinWorldPair,
} from "../support/index.js";

test("AgentRngState is deterministic, self-contained, and round-trips snapshots cleanly", () => {
  let rngA = createAgentRng("ws4-seed-alpha");
  let rngB = createAgentRng("ws4-seed-alpha");
  const seqA: number[] = [];
  const seqB: number[] = [];

  for (let i = 0; i < 16; i += 1) {
    const drawA = nextAgentInt(rngA, 10);
    const drawB = nextAgentInt(rngB, 10);
    rngA = drawA.next;
    rngB = drawB.next;
    seqA.push(drawA.value);
    seqB.push(drawB.value);
  }
  assert.deepEqual(seqA, seqB);

  const snap = snapshotAgentRng(rngA);
  const restored = restoreAgentRng(snap);
  assert.equal(nextAgentInt(rngA, 100).value, nextAgentInt(restored, 100).value);

  // Guard against non-uint32 numeric seeds and maxExclusive > 2^32
  assert.throws(() => createAgentRng(1.5), RangeError);
  assert.throws(() => createAgentRng(0x100000000), RangeError);
  assert.throws(() => nextAgentInt(rngA, 0x100000001), RangeError);
});

test("enumerateCandidateActions deterministically enumerates composed ActionBuilder trees", () => {
  const builder: ActionBuilder = {
    kind: "missions.assign",
    describe(draft) {
      if (draft["mission"] === undefined) {
        return {
          step: "mission",
          canCommit: false,
          options: [
            { id: "D", label: "Diplomacy", enabled: true, data: { missionCode: "D" } },
            { id: "R", label: "Start Rebellion", enabled: true, data: { missionCode: "R" } },
            { id: "A", label: "Assassination", enabled: false, disabledReason: "No target" },
          ],
        };
      }
      return {
        step: "confirm",
        canCommit: true,
        options: [],
      };
    },
    build(draft) {
      if (typeof draft["missionCode"] !== "string") {
        return null;
      }
      return {
        kind: "missions.assign",
        payload: { missionCode: draft["missionCode"] },
      };
    },
  };

  const candidates = enumerateCandidateActions({ mode: "composed", builder });
  assert.equal(candidates.length, 2);
  assert.deepEqual(
    candidates.map((c) => c.payload["missionCode"]),
    ["D", "R"],
  );

  // Pathological builder that never commits must terminate via maxVisitedDrafts and signal truncation
  let stepCounter = 0;
  const runawayBuilder: ActionBuilder = {
    kind: "ops.move",
    describe() {
      stepCounter += 1;
      return {
        step: `s_${stepCounter}`,
        canCommit: false,
        options: [
          { id: `opt_a_${stepCounter}`, label: "A", enabled: true },
          { id: `opt_b_${stepCounter}`, label: "B", enabled: true },
        ],
      };
    },
    build() {
      return null;
    },
  };
  const bounded = enumerateCandidateActionsWithMeta({ mode: "composed", builder: runawayBuilder }, 8, 25);
  assert.equal(bounded.actions.length, 0);
  assert.equal(bounded.truncated, true);
});

test("RandomLegalAgent supports uniform, aggressive, and chaotic policies with deep-freeze immutability", () => {
  const catalog = createSyntheticPublicCatalog();
  const fixture = DECISION_FIXTURES["combat.declare"];
  const legal: LegalActionSet = {
    mode: "enumerated",
    actions: [
      { kind: "combat.declare", payload: { declare: false } },
      { kind: "combat.declare", payload: { declare: true, environId: "env_01" } },
    ],
  };

  for (const policy of ["uniform", "aggressive", "chaotic"] as const) {
    const a1 = new RandomLegalAgent({ role: "insurgent", policy, seed: "policy-seed-1" });
    const a2 = new RandomLegalAgent({ role: "insurgent", policy, seed: "policy-seed-1" });

    const obs1 = deepFreeze(structuredClone(fixture.observed));
    const obs2 = structuredClone(fixture.observed);
    const cat1 = deepFreeze(structuredClone(catalog));
    const cat2 = structuredClone(catalog);

    const pick1 = a1.selectDecision({ observed: obs1, prompt: fixture.prompt, legal, catalog: cat1 });
    const pick2 = a2.selectDecision({ observed: obs2, prompt: fixture.prompt, legal, catalog: cat2 });

    assert.deepEqual(pick1, pick2);
    assertDeepFrozenTree(obs1, "RandomLegalAgent pre-frozen observed input");
    assertDeepFrozenTree(cat1, "RandomLegalAgent pre-frozen catalog input");
    // Caller-owned unfrozen inputs are NOT frozen in place as a side effect
    assert.equal(isDeepFrozen(obs2), false);
    assert.equal(isDeepFrozen(cat2), false);
  }

  // Verify injected sampler override works deterministically
  const fixedSamplerAgent = new RandomLegalAgent({
    role: "hegemony",
    policy: "uniform",
    sampler: () => 1,
  });
  const picked = fixedSamplerAgent.selectDecision({
    observed: structuredClone(fixture.observed),
    prompt: fixture.prompt,
    legal,
    catalog: structuredClone(catalog),
  });
  assert.equal(picked.payload["declare"], true);
});

test("StarSystemHeuristicAgent applies role-specific profiles, updates public belief tracker, and freezes inputs", () => {
  const catalog = createSyntheticPublicCatalog();
  const fixture = DECISION_FIXTURES["missions.assign"];
  const legal: LegalActionSet = {
    mode: "enumerated",
    actions: [
      { kind: "missions.assign", payload: { pass: true } },
      { kind: "missions.assign", payload: { missionCode: "P", environId: "env_01" } },
      { kind: "missions.assign", payload: { missionCode: "R", environId: "env_01" } },
    ],
  };

  const insAgent = new StarSystemHeuristicAgent({ role: "insurgent", seed: "h-ins-1" });
  const obs = deepFreeze(structuredClone(fixture.observed));
  const cat = deepFreeze(structuredClone(catalog));
  const action = insAgent.selectDecision({
    observed: obs,
    prompt: fixture.prompt,
    legal,
    catalog: cat,
  });
  assert.equal(action.payload["missionCode"], "R");
  assertDeepFrozenTree(obs, "HeuristicAgent pre-frozen observed input");
  assertDeepFrozenTree(cat, "HeuristicAgent pre-frozen catalog input");

  // Public belief tracker estimates concealed Hegemony stack in env_01 without peeking at hidden state
  const est = insAgent.getBeliefTracker().estimateStackStrength("env_01");
  assert.notEqual(est, null);
  assert.equal(est?.count, 1);
  assert.ok((est?.expectedStrength ?? 0) >= 1);

  // Snapshot/restore preserves belief state and rejects policyVersion mismatch
  const snap = insAgent.snapshotMemory();
  const cloned = new StarSystemHeuristicAgent({ role: "insurgent", seed: "different-seed" });
  cloned.restoreMemory(snap);
  assert.equal(
    canonicalStringify(cloned.getBeliefTracker().snapshot()),
    canonicalStringify(insAgent.getBeliefTracker().snapshot()),
  );
  assert.throws(
    () => cloned.restoreMemory({ ...snap, policyVersion: "wrong-policy-v0" }),
    RangeError,
  );
  // Restoring a snapshot without belief clears stale estimates
  cloned.restoreMemory({
    policyVersion: snap.policyVersion,
    agentId: snap.agentId,
    role: snap.role,
    rng: snap.rng,
  });
  assert.equal(cloned.getBeliefTracker().getAllEstimates().length, 0);
});

test("Twin-World Agent Equivalence: agents emit identical action sequences across hidden-secret twin worlds", () => {
  const twin = createTwinWorldPair("insurgent", "missions.assign");
  assertObservationNonInterference(twin.worldA.observed, twin.worldB.observed);

  const legal: LegalActionSet = {
    mode: "enumerated",
    actions: [
      { kind: "missions.assign", payload: { pass: true } },
      { kind: "missions.assign", payload: { missionCode: "D", environId: "env_01" } },
      { kind: "missions.assign", payload: { missionCode: "C", environId: "env_01" } },
      { kind: "missions.assign", payload: { missionCode: "S", environId: "env_01" } },
    ],
  };

  const agentsA = [
    new RandomLegalAgent({ role: "insurgent", policy: "chaotic", seed: "twin-r-1" }),
    new StarSystemHeuristicAgent({ role: "insurgent", seed: "twin-h-1" }),
  ];
  const agentsB = [
    new RandomLegalAgent({ role: "insurgent", policy: "chaotic", seed: "twin-r-1" }),
    new StarSystemHeuristicAgent({ role: "insurgent", seed: "twin-h-1" }),
  ];

  for (let i = 0; i < agentsA.length; i += 1) {
    const traceA: GameAction[] = [];
    const traceB: GameAction[] = [];
    for (let step = 0; step < 5; step += 1) {
      traceA.push(
        agentsA[i]!.selectDecision({
          observed: twin.worldA.observed,
          prompt: twin.prompt,
          legal,
          catalog: twin.catalog,
        }),
      );
      traceB.push(
        agentsB[i]!.selectDecision({
          observed: twin.worldB.observed,
          prompt: twin.prompt,
          legal,
          catalog: twin.catalog,
        }),
      );
    }
    assertTraceNonInterference(traceA, traceB);
  }
});

interface PairedSeedBenchmarkResult {
  readonly games: number;
  readonly heuristicWinRate: number;
  readonly randomBaselineWinRate: number;
  readonly improvementPercentagePoints: number;
  readonly meetsStrengthGate: boolean;
}

/**
 * Paired-seed benchmark evaluator wired for Wave 3 live host execution:
 * Gate target: heuristic win rate >= 80% AND >= +25 percentage points over random on the same side.
 */
function evaluatePairedSeedBenchmark(
  games: number,
  playMatch: (seed: number, seatPolicy: "heuristic" | "random", role: Role) => Role,
  role: Role,
): PairedSeedBenchmarkResult {
  let heuristicWins = 0;
  let randomWins = 0;
  for (let seed = 1; seed <= games; seed += 1) {
    if (playMatch(seed, "heuristic", role) === role) {
      heuristicWins += 1;
    }
    if (playMatch(seed, "random", role) === role) {
      randomWins += 1;
    }
  }
  const heuristicWinRate = heuristicWins / games;
  const randomBaselineWinRate = randomWins / games;
  const improvementPercentagePoints = (heuristicWinRate - randomBaselineWinRate) * 100;
  return {
    games,
    heuristicWinRate,
    randomBaselineWinRate,
    improvementPercentagePoints,
    meetsStrengthGate: heuristicWinRate >= 0.8 && improvementPercentagePoints >= 25,
  };
}

test("Paired-seed live benchmark executes deterministically through LocalGameHost with both sides", async () => {
  const reportA = await runAiBenchmark({
    games: 4,
    seed: "unit-bench-v1",
    scenario: "both",
    json: false,
  });
  const reportB = await runAiBenchmark({
    games: 4,
    seed: "unit-bench-v1",
    scenario: "both",
    json: false,
  });

  assert.equal(reportA.gamesPerPairing, 4);
  assert.equal(reportA.pairings.randomVsRandom.drawsOrIncomplete, 0);
  assert.equal(reportA.pairings.heuristicInsurgentVsRandomHegemony.drawsOrIncomplete, 0);
  assert.equal(reportA.pairings.randomInsurgentVsHeuristicHegemony.drawsOrIncomplete, 0);
  // Strict determinism across identical paired seeds
  assert.deepEqual(reportA.sides, reportB.sides);
  assert.deepEqual(reportA.pairings, reportB.pairings);

  // Verify production gate math directly, including threshold boundaries and incomplete-match invalidation
  const mkPairing = (insWins: number, hegWins: number, incomplete = 0): PairingStats => ({
    pairing: "test",
    games: insWins + hegWins + incomplete,
    completedGames: insWins + hegWins,
    insurgentWins: insWins,
    hegemonyWins: hegWins,
    drawsOrIncomplete: incomplete,
    incompleteRecords: [],
    instantVictoryWins: 0,
    turnLimitWins: insWins + hegWins,
    insurgentWinRate: insWins / (insWins + hegWins + incomplete),
    hegemonyWinRate: hegWins / (insWins + hegWins + incomplete),
    avgInsurgentVp: 10,
  });

  const exactPass = computeSideBenchmarkSummary("insurgent", mkPairing(80, 20, 0), mkPairing(55, 45, 0));
  assert.equal(exactPass.meetsWinRateTarget, true);
  assert.equal(exactPass.meetsImprovementTarget, true);
  assert.equal(exactPass.meetsStrengthGate, true);

  // Incomplete baseline games MUST invalidate the gate even if raw win rates look >= 80% / >= +25pp
  const invalidIncomplete = computeSideBenchmarkSummary("insurgent", mkPairing(80, 20, 0), mkPairing(50, 20, 30));
  assert.equal(invalidIncomplete.incompletePairedGames, 30);
  assert.equal(invalidIncomplete.meetsStrengthGate, false);
});

test("ConcealedStackBeliefTracker clears estimates when stacks disappear and rejects cross-role restore", () => {
  const catalog = createSyntheticPublicCatalog();
  const tracker = new ConcealedStackBeliefTracker("insurgent");
  const fixture = DECISION_FIXTURES["missions.assign"];
  tracker.update(fixture.observed, catalog);
  assert.equal(tracker.getAllEstimates().length, 1);

  const emptyObs = {
    ...fixture.observed,
    planets: (fixture.observed.planets ?? []).map((p) => ({
      ...p,
      environs: p.environs.map((e) => ({ ...e, military: [] })),
    })),
  };
  tracker.update(emptyObs, catalog);
  assert.equal(tracker.getAllEstimates().length, 0);

  const hegTracker = new ConcealedStackBeliefTracker("hegemony");
  assert.throws(() => hegTracker.restore(tracker.snapshot()), RangeError);
});

test("Regression: benchmark seed bench:1:pair:181:scn_flashpoint completes cleanly without mission loop", async () => {
  const loaded = loadCampaignPackFromDir(path.resolve(process.cwd(), "examples/minimal-sandbox"));
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;

  const gameSeed = "bench:1:pair:181:scn_flashpoint";
  const session = createStarSystemSession(loaded.value, "scn_flashpoint", gameSeed);
  const clients: Record<Role, SeatClient<Role>> = {
    insurgent: session.insurgentClient as SeatClient<Role>,
    hegemony: session.hegemonyClient as SeatClient<Role>,
  };
  const agents = {
    insurgent: new RandomLegalAgent({
      role: "insurgent",
      policy: "uniform",
      seed: `${gameSeed}:ins`,
      freezeInputs: false,
    }),
    hegemony: new StarSystemHeuristicAgent({
      role: "hegemony",
      seed: `${gameSeed}:heg`,
      freezeInputs: false,
    }),
  };

  let decisions = 0;
  while (decisions < 1200) {
    const snap = session.host.getStateSnapshot();
    if (snap.board?.outcome !== null && snap.board?.outcome !== undefined) {
      assert.ok(snap.board.outcome.winner === "insurgent" || snap.board.outcome.winner === "hegemony");
      return;
    }
    const win = snap.activeDecisionWindow;
    assert.ok(win !== null && win !== undefined, "Session stalled without DecisionWindow");
    const activeRoles: Role[] =
      win.mode === "single" ? [win.prompt.role] : win.prompts.map((p) => p.role);
    let submittedThisIteration = 0;
    for (const role of activeRoles) {
      const rv = await clients[role].getView();
      const prompt = rv.observed.visiblePrompts?.[0];
      if (prompt === undefined) continue;
      const legal = session.kernel.intents.legalFor(rv.observed, prompt, rv.catalog);
      const action = agents[role].selectDecision({
        observed: rv.observed,
        prompt,
        legal,
        catalog: rv.catalog,
        queries: session.queries,
      });
      const res = await clients[role].submit({
        expectedView: rv.view,
        promptId: prompt.promptId,
        action,
      });
      assert.equal(res.ok, true, res.ok ? "" : `${res.code}: ${res.message}`);
      decisions += 1;
      submittedThisIteration += 1;
    }
    assert.ok(
      submittedThisIteration > 0,
      "Expected at least one active role to have a visible prompt per DecisionWindow",
    );
  }

  assert.fail("Expected bench:1:pair:181:scn_flashpoint to finish within 1200 decisions");
});

test("Regression: benchmark seed bench:1:pair:136:scn_spark completes cleanly after Detection E", async () => {
  const loaded = loadCampaignPackFromDir(path.resolve(process.cwd(), "examples/minimal-sandbox"));
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;

  const gameSeed = "bench:1:pair:136:scn_spark";
  const session = createStarSystemSession(loaded.value, "scn_spark", gameSeed);
  const clients: Record<Role, SeatClient<Role>> = {
    insurgent: session.insurgentClient as SeatClient<Role>,
    hegemony: session.hegemonyClient as SeatClient<Role>,
  };
  const agents = {
    insurgent: new RandomLegalAgent({
      role: "insurgent",
      policy: "uniform",
      seed: `${gameSeed}:ins`,
      freezeInputs: false,
    }),
    hegemony: new RandomLegalAgent({
      role: "hegemony",
      policy: "uniform",
      seed: `${gameSeed}:heg`,
      freezeInputs: false,
    }),
  };

  let decisions = 0;
  while (decisions < 1200) {
    const snap = session.host.getStateSnapshot();
    if (snap.board?.outcome !== null && snap.board?.outcome !== undefined) {
      assert.ok(snap.board.outcome.winner === "insurgent" || snap.board.outcome.winner === "hegemony");
      return;
    }
    const win = snap.activeDecisionWindow;
    assert.ok(win !== null && win !== undefined, "Session stalled without DecisionWindow");
    const activeRoles: Role[] =
      win.mode === "single" ? [win.prompt.role] : win.prompts.map((p) => p.role);
    let submittedThisIteration = 0;
    for (const role of activeRoles) {
      const rv = await clients[role].getView();
      const prompt = rv.observed.visiblePrompts?.[0];
      if (prompt === undefined) continue;
      const legal = session.kernel.intents.legalFor(rv.observed, prompt, rv.catalog);
      const action = agents[role].selectDecision({
        observed: rv.observed,
        prompt,
        legal,
        catalog: rv.catalog,
        queries: session.queries,
      });
      const res = await clients[role].submit({
        expectedView: rv.view,
        promptId: prompt.promptId,
        action,
      });
      assert.equal(res.ok, true, res.ok ? "" : `${res.code}: ${res.message}`);
      decisions += 1;
      submittedThisIteration += 1;
    }
    assert.ok(
      submittedThisIteration > 0,
      "Expected at least one active role to have a visible prompt per DecisionWindow",
    );
  }

  assert.fail("Expected bench:1:pair:136:scn_spark to finish within 1200 decisions");
});

test("Review 3/3 P2-5: RandomLegalAgent and StarSystemHeuristicAgent exportState()/importState() round-trip continuation state cleanly", () => {
  const r1 = new RandomLegalAgent({ role: "insurgent", policy: "aggressive", seed: "cont-rand-1" });
  const r2 = new RandomLegalAgent({ role: "insurgent", policy: "aggressive", seed: "different-seed" });
  const fixture = DECISION_FIXTURES["missions.drawOrStop"];
  const catalog = createSyntheticPublicCatalog();
  const legalDraw = {
    mode: "enumerated" as const,
    actions: [
      { kind: "missions.drawOrStop" as const, payload: { decision: "draw" } },
      { kind: "missions.drawOrStop" as const, payload: { decision: "stop" } },
    ],
  };
  r1.selectDecision({ observed: fixture.observed, prompt: fixture.prompt, legal: legalDraw, catalog });
  const exportedR = r1.exportState();
  assert.equal(exportedR.agentId, r1.id);
  assert.equal(exportedR.policyVersion, r1.policyVersion);
  r2.importState(exportedR);
  assert.deepEqual(r2.exportState(), exportedR);

  const h1 = new StarSystemHeuristicAgent({ role: "hegemony", seed: "cont-heur-1" });
  const h2 = new StarSystemHeuristicAgent({ role: "hegemony", seed: "other-seed" });
  const assignFixture = DECISION_FIXTURES["missions.assign"];
  const legalAssign = {
    mode: "enumerated" as const,
    actions: [{ kind: "missions.assign" as const, payload: { assignments: [] } }],
  };
  h1.selectDecision({
    observed: assignFixture.observed,
    prompt: assignFixture.prompt,
    legal: legalAssign,
    catalog,
  });
  const exportedH = h1.exportState();
  assert.equal(exportedH.agentId, h1.id);
  assert.equal(exportedH.policyVersion, h1.policyVersion);
  assert.ok(exportedH.belief !== undefined);
  h2.importState(exportedH);
  assert.deepEqual(h2.exportState(), exportedH);
});

test("L-P2-11: ConcealedStackBeliefTracker excludes zero-capacity hidden templates from prior bounds and mean", () => {
  const baseCatalog = createSyntheticPublicCatalog();
  const catalogWithZeroCap = {
    ...baseCatalog,
    units: [
      {
        id: "u_heg_zero_cap_heavy",
        name: "Unavailable Heavy",
        role: "hegemony" as const,
        category: "line" as const,
        environCombat: 9,
        spaceCombat: 0,
        mobile: true,
        hiddenStrength: true,
        forcePointCost: 5,
        availableTiers: ["star_system" as const],
      },
      {
        id: "u_heg_active_patrol",
        name: "Active Patrol",
        role: "hegemony" as const,
        category: "patrol" as const,
        environCombat: 2,
        spaceCombat: 0,
        mobile: true,
        hiddenStrength: true,
        forcePointCost: 2,
        availableTiers: ["star_system" as const],
      },
    ],
    factions: baseCatalog.factions.map((f) =>
      f.role === "hegemony"
        ? {
            ...f,
            unitPoolLimits: {
              u_heg_zero_cap_heavy: 0,
              u_heg_active_patrol: 4,
            },
          }
        : f,
    ),
  };

  const tracker = new ConcealedStackBeliefTracker("insurgent");
  const fixture = DECISION_FIXTURES["missions.assign"];
  tracker.update(fixture.observed, catalogWithZeroCap);

  const est = tracker.estimateStackStrength("env_01");
  assert.notEqual(est, null);
  assert.equal(est?.minStrength, 2);
  assert.equal(est?.maxStrength, 2);
  assert.equal(est?.expectedStrength, 2);
});

test("L-P2-11: StarSystemHeuristicAgent invokes previewDefenseFire and previewSearchOdds for production base.fire and military search.declare payloads", () => {
  const catalog = createSyntheticPublicCatalog();
  const baseFireFixture = DECISION_FIXTURES["base.fire"];
  const searchFixture = DECISION_FIXTURES["search.declare"];

  let defenseFireCalls = 0;
  let searchCalls = 0;
  let capturedLeaderId: string | null | undefined;

  const stubQueries = {
    previewDefenseFire: (_view: unknown, _cat: unknown, params: { readonly planetId: string; readonly unitIds: readonly string[] }) => {
      defenseFireCalls += 1;
      assert.equal(typeof params.planetId, "string");
      return {
        kind: "exact" as const,
        value: {
          breakdown: {
            title: "Defense Fire",
            baseLabel: "3-1",
            terms: [],
            finalColumnOrTarget: "3-1",
            notes: [],
          },
          expectedUnitLossRange: [0, 0] as const,
          baseDownProbability: { numerator: 5, denominator: 6 },
          baseLevelDropProbability: { numerator: 4, denominator: 6 },
        },
      };
    },
    previewSearchOdds: (
      _view: unknown,
      _cat: unknown,
      params: { readonly environId: string; readonly searchType: string; readonly leaderId?: string | null },
    ) => {
      searchCalls += 1;
      capturedLeaderId = params.leaderId;
      return {
        kind: "exact" as const,
        value: {
          breakdown: {
            title: "Search",
            baseLabel: "Military",
            terms: [],
            finalColumnOrTarget: "5",
            notes: [],
          },
          foundProbability: { numerator: 5, denominator: 6 },
          consumesRng: true,
        },
      };
    },
  } as unknown as NonNullable<Parameters<StarSystemHeuristicAgent["selectDecision"]>[0]["queries"]>;

  const agent = new StarSystemHeuristicAgent({ role: "hegemony", seed: "lp2-11-query-test", tieBreakNoise: 0 });

  // Production base.fire payload has `{ fire: true }` / `{ fire: false }` with NO unitIds
  const fireChoice = agent.selectDecision({
    observed: baseFireFixture.observed,
    prompt: { ...baseFireFixture.prompt, context: { ...baseFireFixture.prompt.context, planetId: "planet_01" } },
    legal: {
      mode: "enumerated",
      actions: [
        { kind: "base.fire", payload: { fire: true } },
        { kind: "base.fire", payload: { fire: false } },
      ],
    },
    catalog,
    queries: stubQueries,
  });
  assert.equal(defenseFireCalls, 1);
  // Because stub preview returns high base-down/drop risk and 0 expected unit losses, agent should decline firing
  assert.equal(fireChoice.payload["fire"], false);

  // Production military search.declare payload has `{ searchType: "military", leaderId }` with NO searcherIds
  const searchChoice = agent.selectDecision({
    observed: searchFixture.observed,
    prompt: { ...searchFixture.prompt, context: { ...searchFixture.prompt.context, environId: "env_01" } },
    legal: {
      mode: "enumerated",
      actions: [
        { kind: "search.declare", payload: { pass: true } },
        { kind: "search.declare", payload: { searchType: "military", leaderId: "op_heg_01" } },
      ],
    },
    catalog,
    queries: stubQueries,
  });
  assert.equal(searchCalls, 1);
  assert.equal(capturedLeaderId, "op_heg_01");
  assert.equal(searchChoice.payload["searchType"], "military");
});
