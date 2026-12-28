import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  adaptV1Agent,
  createDecisionContext,
  createObserveContext,
  DEFAULT_WORK_BUDGETS,
  deriveBeliefEventRng,
  deriveDecisionRng,
  foldAgentHistory,
  RandomLegalAgent,
  type AiProfileConfig,
  type DecisionRecord,
  type RoleSetup,
} from "../../engine/ai/index.js";
import type { ObservationBatch, ObservationEvent, ObservedStateV2 } from "../../engine/core/observation.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../engine/core/config.js";
import { buildLegalActionSpace, createLegalActionSpace } from "../../engine/rules/forward-model/legal-space.js";
import type { PublicRules } from "../../engine/rules/forward-model/types.js";

function makeBaseObserved(obsSeq = 0): ObservedStateV2 {
  return {
    viewerRole: "insurgent",
    campaignId: "camp_test",
    scenarioId: "scen_test",
    tier: "star_system",
    obsSeq,
    turn: 1,
    phase: "movement",
    activeTurnRole: "insurgent",
    turnLimit: 6,
    intelObjective: { insurgent: false, hegemony: false },
    planets: [],
    deckSummary: null,
    waitingOn: [],
    hasActiveDecision: true,
    hq: { mode: "disabled" },
    terminalOutcome: null,
  };
}

function makePublicRules(): PublicRules {
  return {
    rulesHash: "rules_hash_v2_test",
    ruleset: DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    catalog: {
      manifest: {} as never,
      scenarioId: "scen_test",
      scenarioName: "Test",
      turnLimit: 6,
      ruleset: DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
      systems: [],
      speciesProfiles: [],
      creatures: [],
      factions: [],
      characters: [],
      units: [],
      missions: [],
      possessions: [],
      transports: [],
      victorySchedule: {} as never,
    },
  };
}

describe("Phase 3.0 PlayerAgentV2, Keyed AgentRng, adaptV1Agent & Deterministic Restore", () => {
  it("splits AgentRng cleanly into belief and decide domains independent of matchSeed and decisionToken", () => {
    const b0 = deriveBeliefEventRng("agent-seed-alpha", 0);
    const b0Copy = deriveBeliefEventRng("agent-seed-alpha", 0);
    const b1 = deriveBeliefEventRng("agent-seed-alpha", 1);
    const d0 = deriveDecisionRng("agent-seed-alpha", 0, 0);

    assert.equal(b0.nextU32(), b0Copy.nextU32());
    assert.notEqual(b0.nextU32(), b1.nextU32());
    assert.notEqual(b0.nextU32(), d0.nextU32());

    // Forking produces deterministic independent child streams
    const f1 = deriveDecisionRng("agent-seed-alpha", 5, 2).fork("rollout-0");
    const f2 = deriveDecisionRng("agent-seed-alpha", 5, 2).fork("rollout-0");
    const f3 = deriveDecisionRng("agent-seed-alpha", 5, 2).fork("rollout-1");
    assert.equal(f1.nextU32(), f2.nextU32());
    assert.notEqual(f1.nextU32(), f3.nextU32());
  });

  it("enforces batch-partition invariance: single combined batch === individual 1-event batches", () => {
    const rules = makePublicRules();
    const roleSetup: RoleSetup = {
      role: "insurgent",
      campaignId: "camp_test",
      scenarioId: "scen_test",
      initialObserved: makeBaseObserved(0),
    };
    const profile: AiProfileConfig = {
      difficulty: "standard",
      budget: DEFAULT_WORK_BUDGETS.standard,
    };

    const events: ObservationEvent[] = [
      { seq: 1, turn: 1, phase: "movement", kind: "phase.changed", body: { phase: "movement" } },
      { seq: 2, turn: 1, phase: "reaction", kind: "phase.changed", body: { phase: "reaction" } },
      { seq: 3, turn: 1, phase: "military_combat", kind: "phase.changed", body: { phase: "military_combat" } },
      { seq: 4, turn: 1, phase: "search", kind: "phase.changed", body: { phase: "search" } },
    ];

    const agentSingle = adaptV1Agent(new RandomLegalAgent({ role: "insurgent", seed: "v1-seed", id: "agent-1" }));
    const agentChunked = adaptV1Agent(new RandomLegalAgent({ role: "insurgent", seed: "v1-seed", id: "agent-1" }));

    agentSingle.init(rules, roleSetup, profile);
    agentChunked.init(rules, roleSetup, profile);

    const obsCtx = createObserveContext("agent-seed-99", profile.budget.maxBeliefParticles);

    // Feed all 4 events in one combined batch
    agentSingle.observe(
      { role: "insurgent", fromSeq: 1, toSeq: 4, events, snapshot: makeBaseObserved(4) },
      obsCtx,
    );

    // Feed 1 event per batch
    for (const evt of events) {
      agentChunked.observe(
        { role: "insurgent", fromSeq: evt.seq, toSeq: evt.seq, events: [evt], snapshot: makeBaseObserved(evt.seq) },
        obsCtx,
      );
    }

    assert.deepEqual(agentSingle.snapshot(), agentChunked.snapshot());
  });

  it("guarantees continuousPlay === snapshotPlusTail === fullRebuild for adaptV1Agent", async () => {
    const rules = makePublicRules();
    const roleSetup: RoleSetup = {
      role: "insurgent",
      campaignId: "camp_test",
      scenarioId: "scen_test",
      initialObserved: makeBaseObserved(0),
    };
    const profile: AiProfileConfig = {
      difficulty: "standard",
      budget: DEFAULT_WORK_BUDGETS.standard,
    };
    const agentSeed = "agent-seed-rebuild-parity";
    const obsCtx = createObserveContext(agentSeed, profile.budget.maxBeliefParticles);

    const allEvents: ObservationEvent[] = [
      { seq: 1, turn: 1, phase: "movement", kind: "phase.changed", body: { phase: "movement" } },
      { seq: 2, turn: 1, phase: "reaction", kind: "phase.changed", body: { phase: "reaction" } },
      { seq: 3, turn: 1, phase: "search", kind: "phase.changed", body: { phase: "search" } },
      { seq: 4, turn: 2, phase: "movement", kind: "turn.advanced", body: { turn: 2, phase: "movement" } },
    ];

    const legal = createLegalActionSpace([
      { type: "ops.move", data: { unitId: "u1", toEnvironId: "e2" } },
      { type: "advance_phase", data: { fromPhase: "movement" } },
    ]);

    // 1. Continuous play
    const continuous = adaptV1Agent(new RandomLegalAgent({ role: "insurgent", seed: "v1-det", id: "agent-a" }));
    continuous.init(rules, roleSetup, profile);

    continuous.observe(
      { role: "insurgent", fromSeq: 1, toSeq: 2, events: allEvents.slice(0, 2), snapshot: makeBaseObserved(2) },
      obsCtx,
    );

    const midSnapshot = continuous.snapshot();

    const streamed: unknown[] = [];
    const dec1Ctx = createDecisionContext(agentSeed, 2, 1, profile.budget, {
      onBestAction: (a) => streamed.push(a),
    });
    const dec1 = await continuous.decide(
      {
        promptOrdinal: 1,
        kind: "ops.move",
        deadlinePhase: "movement",
        context: {},
        legalActions: legal,
        observed: makeBaseObserved(2),
      },
      dec1Ctx,
    );
    assert.equal(streamed.length, 1);

    const decisionRecords: DecisionRecord[] = [
      {
        obsSeq: 2,
        promptOrdinal: 1,
        action: dec1.action,
        workConsumed: dec1.workConsumed,
        aborted: false,
        planAfter: dec1.planAfter,
      },
    ];

    continuous.observe(
      { role: "insurgent", fromSeq: 3, toSeq: 4, events: allEvents.slice(2), snapshot: makeBaseObserved(4) },
      obsCtx,
    );
    const continuousFinalSnap = continuous.snapshot();

    // 2. Snapshot + tail restore
    const restored = adaptV1Agent(new RandomLegalAgent({ role: "insurgent", seed: "v1-det", id: "agent-a" }));
    restored.init(rules, roleSetup, profile);
    const tailBatch: ObservationBatch = {
      role: "insurgent",
      fromSeq: 3,
      toSeq: 4,
      events: allEvents.slice(2),
      snapshot: makeBaseObserved(4),
    };
    restored.restore(midSnapshot, tailBatch, decisionRecords, obsCtx);
    const restoredFinalSnap = restored.snapshot();

    // 3. Full rebuild from scratch via foldAgentHistory
    const rebuilt = adaptV1Agent(new RandomLegalAgent({ role: "insurgent", seed: "v1-det", id: "agent-a" }));
    const rebuiltFinalSnap = foldAgentHistory(
      rebuilt,
      rules,
      roleSetup,
      profile,
      allEvents,
      makeBaseObserved(4),
      decisionRecords,
      obsCtx,
    );

    assert.deepEqual(restoredFinalSnap, continuousFinalSnap);
    assert.deepEqual(rebuiltFinalSnap, continuousFinalSnap);

    // Next decision after continuous / snapshot+tail / fullRebuild is also bit-identical
    const nextDecCtxA = createDecisionContext(agentSeed, 4, 2, profile.budget);
    const nextDecCtxB = createDecisionContext(agentSeed, 4, 2, profile.budget);
    const nextDecCtxC = createDecisionContext(agentSeed, 4, 2, profile.budget);

    const req = {
      promptOrdinal: 2,
      kind: "ops.move" as const,
      deadlinePhase: "movement",
      context: {},
      legalActions: legal,
      observed: makeBaseObserved(4),
    };
    const [rA, rB, rC] = await Promise.all([
      continuous.decide(req, nextDecCtxA),
      restored.decide(req, nextDecCtxB),
      rebuilt.decide(req, nextDecCtxC),
    ]);
    assert.deepEqual(rB.action, rA.action);
    assert.deepEqual(rC.action, rA.action);
  });

  it("5068456343: rejects unwrapped Phase 0 PlayerAgent lacking memory hooks/stateless opt-in, and preserves stateful Phase 0 memory across restore()", async () => {
    const makeAlternatingPhase0Agent = (id: string) => {
      let toggle = 0;
      return {
        agent: {
          id,
          role: "insurgent" as const,
          chooseAction(_obs: unknown, legal: readonly import("../../engine/core/actions.js").ActionPayload[]) {
            const chosen = legal[toggle % legal.length]!;
            toggle += 1;
            return chosen;
          },
        },
        exportPolicyState: () => ({ toggle }),
        importPolicyState: (s: Readonly<Record<string, unknown>>) => {
          toggle = typeof s["toggle"] === "number" ? s["toggle"] : 0;
        },
      };
    };

    // (a) Unwrapped Phase 0 agent without hooks or { stateless: true } MUST throw
    const raw = makeAlternatingPhase0Agent("phase0-raw");
    assert.throws(() => adaptV1Agent(raw.agent), /exportPolicyState/);

    // Stateless opt-in works explicitly
    const statelessWrapped = adaptV1Agent(raw.agent, { stateless: true });
    assert.equal(statelessWrapped.contractVersion, 2);

    // (b) With exportPolicyState/importPolicyState hooks, continuous vs restored select identical actions!
    const rules = makePublicRules();
    const roleSetup: RoleSetup = {
      role: "insurgent",
      campaignId: "camp_test",
      scenarioId: "scen_test",
      initialObserved: makeBaseObserved(0),
    };
    const profile: AiProfileConfig = {
      difficulty: "standard",
      budget: DEFAULT_WORK_BUDGETS.standard,
    };
    const legal = createLegalActionSpace([
      { type: "ops.move", data: { unitId: "u1", destinationEnvironId: "e2" } },
      { type: "advance_phase", data: { fromPhase: "movement" } },
    ]);
    const obsCtx = createObserveContext("phase0-stateful-seed", profile.budget.maxBeliefParticles);

    const a = makeAlternatingPhase0Agent("phase0-alt");
    const continuous = adaptV1Agent(a.agent, {
      exportPolicyState: a.exportPolicyState,
      importPolicyState: a.importPolicyState,
    });
    continuous.init(rules, roleSetup, profile);
    const snap0 = continuous.snapshot();

    const dec1 = await continuous.decide(
      {
        promptOrdinal: 1,
        kind: "ops.move",
        deadlinePhase: "movement",
        context: {},
        legalActions: legal,
        observed: makeBaseObserved(0),
      },
      createDecisionContext("phase0-stateful-seed", 0, 1, profile.budget),
    );
    const records: DecisionRecord[] = [
      {
        obsSeq: 0,
        promptOrdinal: 1,
        action: dec1.action,
        workConsumed: dec1.workConsumed,
        aborted: false,
        planAfter: dec1.planAfter,
      },
    ];

    const b = makeAlternatingPhase0Agent("phase0-alt");
    const restored = adaptV1Agent(b.agent, {
      exportPolicyState: b.exportPolicyState,
      importPolicyState: b.importPolicyState,
    });
    restored.init(rules, roleSetup, profile);
    restored.restore(
      snap0,
      { role: "insurgent", fromSeq: 0, toSeq: 0, events: [], snapshot: makeBaseObserved(0) },
      records,
      obsCtx,
    );

    const nextReq = {
      promptOrdinal: 2,
      kind: "ops.move" as const,
      deadlinePhase: "movement",
      context: {},
      legalActions: legal,
      observed: makeBaseObserved(0),
    };
    const nextCont = await continuous.decide(
      nextReq,
      createDecisionContext("phase0-stateful-seed", 0, 2, profile.budget),
    );
    const nextRest = await restored.decide(
      nextReq,
      createDecisionContext("phase0-stateful-seed", 0, 2, profile.budget),
    );
    assert.deepEqual(nextRest.action, nextCont.action);
    assert.deepEqual(restored.snapshot(), continuous.snapshot());
  });

  it("5068849390: adaptV1Agent preserves public board (planets, deckSummary, turnContext) when adapting V2 observations without legacyObserved", async () => {
    let candidateCount = 0;
    let seenPlanets = 0;
    let seenDeckDrawCount = -1;
    let seenActiveRole: string | undefined;

    const boardInspectingPhase0Agent = {
      id: "board-inspector",
      role: "insurgent" as const,
      chooseAction(
        obs: import("../../engine/core/projection/types.js").ObservedState,
        legal: readonly import("../../engine/core/actions.js").ActionPayload[],
      ) {
        candidateCount = legal.length;
        seenPlanets = obs.planets?.length ?? 0;
        seenDeckDrawCount = obs.deckSummary?.drawPileCount ?? -1;
        seenActiveRole = obs.turnContext?.activeTurnRole;
        // Pick action targeting the planet with concealed enemy presence
        const targetPlanet = obs.planets?.find((p) =>
          p.environs.some((e) => e.military.some((m) => m.kind === "concealed_stack" && m.role === "hegemony")),
        );
        if (targetPlanet !== undefined) {
          const match = legal.find((a) => a.data?.["targetPlanetId"] === targetPlanet.id);
          if (match !== undefined) return match;
        }
        return legal[legal.length - 1]!;
      },
    };

    const obsV2: ObservedStateV2 = {
      ...makeBaseObserved(3),
      deckSummary: {
        drawPileCount: 12,
        discardPileCount: 4,
        resolvingCount: 0,
        reservedBonusCount: 1,
      },
      planets: [
        {
          id: "planet_alpha",
          controlState: "hegemony_controlled",
          actualController: "hegemony",
          loyalty: 1,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_alpha_1",
              planetId: "planet_alpha",
              military: [
                {
                  kind: "concealed_stack",
                  role: "hegemony",
                  environId: "env_alpha_1",
                  count: 2,
                  handle: "h_1",
                  firstObservedSeq: 1,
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

    const legal = createLegalActionSpace([
      { type: "ops.move", data: { targetPlanetId: "planet_alpha" } },
      { type: "advance_phase", data: { fromPhase: "movement" } },
    ]);

    const wrapped = adaptV1Agent(boardInspectingPhase0Agent, { stateless: true });
    const rules = makePublicRules();
    const profile: AiProfileConfig = {
      difficulty: "standard",
      budget: DEFAULT_WORK_BUDGETS.standard,
    };
    wrapped.init(
      rules,
      {
        role: "insurgent",
        campaignId: "camp_test",
        scenarioId: "scen_test",
        initialObserved: obsV2,
      },
      profile,
    );

    // Pure V2 path (NO legacyObserved)
    const pureV2Res = await wrapped.decide(
      {
        promptOrdinal: 1,
        kind: "ops.move",
        deadlinePhase: "movement",
        context: {},
        legalActions: legal,
        observed: obsV2,
      },
      createDecisionContext("board-compat-seed", 3, 1, profile.budget),
    );

    const context = { groupIds: Array.from({ length: 6 }, (_, i) => "g" + i) };
    await wrapped.decide({ promptOrdinal: 2, kind: "missions.bonusOrder", deadlinePhase: "mission",
      context, observed: obsV2, legalActions: buildLegalActionSpace(obsV2, rules, { kind: "missions.bonusOrder", context }) },
      createDecisionContext("bonus", 3, 2, { ...profile.budget, maxSearchNodes: 2 }));
    assert.equal(candidateCount, 2);
    assert.equal(seenPlanets, 1);
    assert.equal(seenDeckDrawCount, 12);
    assert.equal(seenActiveRole, "insurgent");
    assert.equal(pureV2Res.action.data?.["targetPlanetId"], "planet_alpha");

    // Legacy path (WITH explicit legacyObserved) must select the exact same action
    const legacyObserved: import("../../engine/core/projection/types.js").ObservedState = {
      viewerRole: "insurgent",
      campaignId: "camp_test",
      scenarioId: "scen_test",
      revision: 3,
      turn: 1,
      phase: "movement",
      pendingDecisions: [],
      knownSecretBaseLocationId: null,
      secretBaseRevealed: false,
      actionCount: 3,
      turnContext: {
        turn: 1,
        turnLimit: 10,
        activeTurnRole: "insurgent",
        phase: "movement",
        intelObjective: { insurgent: false, hegemony: false },
      },
      deckSummary: {
        drawPileCount: 12,
        discardPileCount: 4,
        resolvingCount: 0,
        reservedBonusCount: 1,
      },
      planets: [
        {
          id: "planet_alpha",
          controlState: "hegemony_controlled",
          actualController: "hegemony",
          loyalty: 1,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            {
              id: "env_alpha_1",
              planetId: "planet_alpha",
              military: [{ kind: "concealed_stack", role: "hegemony", environId: "env_alpha_1", count: 2 }],
              operatives: [],
              missionGroups: [],
              hasInsurgentCamp: false,
              reactionStatus: "available",
            },
          ],
        },
      ],
    };

    const legacyRes = await wrapped.decide(
      {
        promptOrdinal: 2,
        kind: "ops.move",
        deadlinePhase: "movement",
        context: {},
        legalActions: legal,
        observed: obsV2,
        legacyObserved,
      },
      createDecisionContext("board-compat-seed", 3, 2, profile.budget),
    );
    assert.deepEqual(pureV2Res.action, legacyRes.action);
  });
});
