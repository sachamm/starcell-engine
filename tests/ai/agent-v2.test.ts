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
import { createLegalActionSpace } from "../../engine/rules/forward-model/legal-space.js";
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
});
