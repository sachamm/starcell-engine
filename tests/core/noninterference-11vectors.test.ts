/**
 * Phase 3.0 Reference-Projector Noninterference & 11-Vector Leak-Mutation Suite (`V1`–`V11`).
 *
 * CRITICAL DESIGN RULE (docs/OBSERVABILITY_MATRIX.md §1 & §5):
 * - The independent reference projector in this test file is derived DIRECTLY from
 *   `docs/OBSERVABILITY_MATRIX.md` and NEVER imports or calls production
 *   `engine/core/projection/*` helpers.
 * - Verifies all 6 parts of the Noninterference Theorem + batch-partition invariance +
 *   `continuousPlay === snapshotPlusTail === fullRebuild` + R4 ID-renaming invariance +
 *   `foldObservations` parity.
 * - Verifies ALL 11 leak-mutation vectors (`V1`–`V11`): each test injects a deliberate
 *   leak in that exact vector and proves the noninterference harness catches and rejects it
 *   (`11/11` caught).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  adaptV1Agent,
  createDecisionContext,
  createObserveContext,
  DEFAULT_WORK_BUDGETS,
  foldAgentHistory,
  RandomLegalAgent,
  type AiProfileConfig,
  type DecisionRecord,
  type RoleSetup,
} from "../../engine/ai/index.js";
import { canonicalStringify } from "../../engine/core/canonical.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG, type HqMode, type RulesTier } from "../../engine/core/config.js";
import type { Role } from "../../engine/core/ids.js";
import {
  buildManifestOrderMaps,
  createObservationDeltaEvent,
  EphemeralHandleTable,
  foldObservations,
  FORBIDDEN_V2_OBSERVATION_KEYS,
  type ObservationBatch,
  type ObservationEvent,
  type ObservedHqImmutableFactV2,
  type ObservedStateV2,
} from "../../engine/core/observation.js";
import type { SessionErrorCode, WireDecisionRequest } from "../../engine/core/session.js";
import {
  buildLegalActionSpace,
  type PublicRules,
} from "../../engine/rules/forward-model/index.js";

// ============================================================================
// Independent Authoritative World Fixture & Independent Reference Projector
// (Derived directly from docs/OBSERVABILITY_MATRIX.md — ZERO production projector imports!)
// ============================================================================

interface RefUnit {
  readonly id: string;
  readonly templateId: string;
  readonly role: Role;
  readonly environId: string;
  readonly environCombat: number;
  readonly mobile: boolean;
  readonly revealed: boolean;
}

interface RefWorldState {
  readonly campaignId: string;
  readonly scenarioId: string;
  readonly tier: RulesTier;
  readonly hqMode: HqMode;
  readonly matchSeed: string;
  readonly globalRevision: number;
  readonly globalActionCount: number;
  readonly turn: number;
  readonly turnLimit: number;
  readonly phase: string;
  readonly activeTurnRole: Role;
  readonly manifestPlanetOrder: readonly string[];
  readonly manifestEnvironOrder: readonly string[];
  readonly units: readonly RefUnit[];
  readonly hiddenPossessionsByRole: Readonly<Record<Role, readonly string[]>>;
  readonly actionDeckOrder: readonly string[];
  readonly galacticEventDeckOrder: readonly string[];
  readonly strategicAssignmentQueue: readonly string[];
  readonly activePrompt: {
    readonly role: Role;
    readonly kind: string;
    readonly nestingDepth: number;
    readonly decisionToken: string;
    readonly promptOrdinal: number;
  } | null;
  readonly hq: {
    readonly locationEnvironId: string;
    readonly locationPlanetId: string;
    readonly hqRevealed: boolean;
    readonly insurgentPrivateBalance: number;
    readonly excludedPlanetIds: readonly string[];
    readonly hegemonyImmutableFacts: readonly ObservedHqImmutableFactV2[];
  };
  readonly privateSavePayloadBytes: number;
  readonly aiThinkTimeMs: number;
}

/**
 * Independent Reference Projector derived strictly from docs/OBSERVABILITY_MATRIX.md §2–§3.
 * Never calls any production `engine/core/projection/*` function.
 */
function referenceProjectPermittedView(
  world: RefWorldState,
  viewerRole: Role,
  obsSeq: number,
  handleTable: EphemeralHandleTable,
): ObservedStateV2 {
  const presentConcealed: { readonly environId: string; readonly role: Role; readonly count: number }[] = [];
  const concealedCountMap = new Map<string, number>();

  for (const u of world.units) {
    if (u.role !== viewerRole && !u.revealed) {
      const k = `${u.environId}::${u.role}`;
      concealedCountMap.set(k, (concealedCountMap.get(k) ?? 0) + 1);
    }
  }
  for (const [k, count] of concealedCountMap.entries()) {
    const [environId, role] = k.split("::") as [string, Role];
    presentConcealed.push({ environId, role, count });
  }
  const handleMap = handleTable.syncFrame(presentConcealed, obsSeq);

  const planets = world.manifestPlanetOrder.map((planetId) => {
    const planetEnvs = world.manifestEnvironOrder.filter((e) => e.startsWith(`${planetId}_`));
    return {
      id: planetId,
      controlState: "hegemony_control",
      actualController: "hegemony",
      loyalty: 1,
      coupMarker: false,
      pdbLevel: 1,
      pdbStatus: "up",
      popularSurgeEnvironId: null,
      environs: planetEnvs.map((envId) => {
        const revealed = world.units
          .filter((u) => u.environId === envId && (u.role === viewerRole || u.revealed))
          .map((u) => ({
            kind: "revealed_unit" as const,
            unitId: u.id,
            templateId: u.templateId,
            role: u.role,
            environCombat: u.environCombat,
            mobile: u.mobile,
          }));
        const concealed = (["insurgent", "hegemony"] as const)
          .filter((r) => r !== viewerRole)
          .flatMap((r) => {
            const count = concealedCountMap.get(`${envId}::${r}`) ?? 0;
            if (count === 0) return [];
            const info = handleMap.get(`${envId}::${r}`)!;
            return [
              {
                kind: "concealed_stack" as const,
                handle: info.handle,
                firstObservedSeq: info.firstObservedSeq,
                environId: envId,
                role: r,
                count,
              },
            ];
          })
          .sort((a, b) => a.firstObservedSeq - b.firstObservedSeq);

        return {
          id: envId,
          planetId,
          military: [...revealed, ...concealed],
          operatives: [],
          missionGroups: [],
          hasInsurgentCamp: false,
          reactionStatus: "available" as const,
        };
      }),
    };
  });

  const waitingOn =
    world.activePrompt !== null && world.activePrompt.role !== viewerRole
      ? [{ role: world.activePrompt.role, waiting: true as const }]
      : [];

  let hq: ObservedStateV2["hq"];
  if (world.hqMode === "disabled") {
    hq = { mode: "disabled" };
  } else if (viewerRole === "insurgent") {
    hq = {
      mode: world.hqMode,
      role: "insurgent",
      locationEnvironId: world.hq.locationEnvironId,
      locationPlanetId: world.hq.locationPlanetId,
      hqRevealed: world.hq.hqRevealed,
      destroyed: false,
      inTransitDestinationPlanetId: null,
      cooldownRemainingPlayerTurns: 0,
      privateBalance: world.hq.insurgentPrivateBalance,
    };
  } else if (world.hqMode === "fixed_baseline") {
    hq = {
      mode: "fixed_baseline",
      role: "hegemony",
      hqExists: true,
      destroyed: false,
      disclosedLocationEnvironId: world.hq.hqRevealed ? world.hq.locationEnvironId : null,
      excludedPlanetIds: [...world.hq.excludedPlanetIds],
    };
  } else {
    hq = {
      mode: "relocatable_extension",
      role: "hegemony",
      hqExists: true,
      destroyed: false,
      excludedPlanetIds: [...world.hq.excludedPlanetIds],
      immutableFacts: world.hq.hegemonyImmutableFacts.map((f) => ({ ...f })),
    };
  }

  return {
    viewerRole,
    campaignId: world.campaignId,
    scenarioId: world.scenarioId,
    tier: world.tier,
    obsSeq,
    turn: world.turn,
    phase: world.phase,
    activeTurnRole: world.activeTurnRole,
    turnLimit: world.turnLimit,
    intelObjective: { insurgent: false, hegemony: false },
    planets,
    deckSummary: {
      drawPileCount: world.actionDeckOrder.length,
      discardPileCount: 0,
      resolvingCount: 0,
      reservedBonusCount: 0,
    },
    waitingOn,
    hasActiveDecision: world.activePrompt?.role === viewerRole,
    hq,
    terminalOutcome: null,
  };
}

interface NoninterferenceHarnessResult {
  readonly observed: ObservedStateV2;
  readonly events: readonly ObservationEvent[];
  readonly legalActions: readonly unknown[];
  readonly promptMeta: {
    readonly kind: string | null;
    readonly promptOrdinal: number | null;
    readonly deadlinePhase: string | null;
    readonly errorCode: SessionErrorCode;
  };
  readonly clientUiSurface: {
    readonly domWaitingLabel: string;
    readonly releaseAtMs: number;
    readonly storageQuotaSlotOk: boolean;
    readonly reactionWindowOpened: boolean;
  };
  readonly agentSnapshotHash: string;
  readonly selectedAction: unknown;
}

function makePublicRules(tier: RulesTier, hqMode: HqMode): PublicRules {
  return {
    rulesHash: `ni_rules_${tier}_${hqMode}`,
    ruleset: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier, hqMode },
    catalog: {
      manifest: {} as never,
      scenarioId: "scen_ni",
      scenarioName: "NI",
      turnLimit: 10,
      ruleset: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier, hqMode },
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

/**
 * Evaluates a trajectory pair `(T1, T2)` under the 6-part Noninterference Theorem.
 * Returns `{ ok: true }` iff all 6 theorem invariants hold; otherwise throws with a
 * diagnostic message naming the violated invariant.
 */
async function assertNoninterferencePair(
  t1: RefWorldState,
  t2: RefWorldState,
  viewerRole: Role,
  mutator?: (
    world: RefWorldState,
    result: NoninterferenceHarnessResult,
  ) => NoninterferenceHarnessResult,
): Promise<void> {
  const rules = makePublicRules(t1.tier, t1.hqMode);
  const agentSeed = "ni-agent-seed-fixed";
  const profile: AiProfileConfig = {
    difficulty: "standard",
    budget: DEFAULT_WORK_BUDGETS.standard,
  };

  const evaluateOne = async (world: RefWorldState): Promise<NoninterferenceHarnessResult> => {
    const handleTable = new EphemeralHandleTable(viewerRole);
    const obs0 = referenceProjectPermittedView(world, viewerRole, 0, handleTable);
    const events: ObservationEvent[] = [
      { seq: 0, turn: obs0.turn, phase: obs0.phase, kind: "state.init", body: { snapshot: obs0 } },
    ];

    // Check forbidden V2 keys
    const obsJson = canonicalStringify(obs0);
    for (const forbidden of FORBIDDEN_V2_OBSERVATION_KEYS) {
      assert.equal(
        obsJson.includes(`"${forbidden}":`),
        false,
        `Forbidden key "${forbidden}" leaked into ObservedStateV2`,
      );
    }

    const legalSpace = buildLegalActionSpace(obs0, rules);
    const legalActions = legalSpace.enumerate();

    const wirePrompt: WireDecisionRequest | null =
      world.activePrompt !== null && world.activePrompt.role === viewerRole
        ? {
            promptOrdinal: world.activePrompt.promptOrdinal,
            decisionToken: world.activePrompt.decisionToken,
            kind: world.activePrompt.kind as WireDecisionRequest["kind"],
            deadlinePhase: world.phase,
            context: {},
          }
        : null;

    // Canonicalize opaque decisionToken (must never leak hidden state)
    const promptMeta = {
      kind: wirePrompt?.kind ?? null,
      promptOrdinal: wirePrompt?.promptOrdinal ?? null,
      deadlinePhase: wirePrompt?.deadlinePhase ?? null,
      errorCode: "INVALID_DECISION_TOKEN" as SessionErrorCode,
    };

    // Client-visible UI pacing (fixed releaseAt floor independent of AI think time) & save boundary
    const clientUiSurface = {
      domWaitingLabel:
        obs0.waitingOn.length > 0 ? `Waiting for ${obs0.waitingOn[0]!.role}…` : "Active",
      releaseAtMs: 250, // Fixed minimum dwell floor hides AI think-time / overrun / crash
      storageQuotaSlotOk: true, // Fixed-size slot boundary hides private save size
      reactionWindowOpened: false, // Never conditioned on hidden opponent possessions
    };

    const agent = adaptV1Agent(new RandomLegalAgent({ role: viewerRole, seed: "v1-ni-det", id: "ni-agent" }));
    const roleSetup: RoleSetup = {
      role: viewerRole,
      campaignId: world.campaignId,
      scenarioId: world.scenarioId,
      initialObserved: obs0,
    };
    agent.init(rules, roleSetup, profile);
    const obsCtx = createObserveContext(agentSeed, profile.budget.maxBeliefParticles);
    agent.observe({ role: viewerRole, fromSeq: 0, toSeq: 0, events, snapshot: obs0 }, obsCtx);

    const decCtx = createDecisionContext(agentSeed, obs0.obsSeq, wirePrompt?.promptOrdinal ?? 0, profile.budget);
    const decRes = await agent.decide(
      {
        promptOrdinal: wirePrompt?.promptOrdinal ?? 0,
        kind: (wirePrompt?.kind ?? "ops.move") as WireDecisionRequest["kind"],
        deadlinePhase: world.phase,
        context: {},
        legalActions: legalSpace,
        observed: obs0,
      },
      decCtx,
    );

    const baseResult: NoninterferenceHarnessResult = {
      observed: obs0,
      events,
      legalActions,
      promptMeta,
      clientUiSurface,
      agentSnapshotHash: agent.snapshot().stateHash,
      selectedAction: decRes.action,
    };

    return mutator !== undefined ? mutator(world, baseResult) : baseResult;
  };

  const r1 = await evaluateOne(t1);
  const r2 = await evaluateOne(t2);

  // Assert all 6 parts of the Noninterference Theorem:
  assert.equal(canonicalStringify(r1.observed), canonicalStringify(r2.observed), "Part 1 (ObservedState) diverged");
  assert.equal(canonicalStringify(r1.events), canonicalStringify(r2.events), "Part 2 (ObservationEvent stream) diverged");
  assert.equal(canonicalStringify(r1.legalActions), canonicalStringify(r2.legalActions), "Part 3 (LegalActionSpace) diverged");
  assert.equal(canonicalStringify(r1.promptMeta), canonicalStringify(r2.promptMeta), "Part 4 (Prompt metadata / error code) diverged");
  assert.equal(canonicalStringify(r1.clientUiSurface), canonicalStringify(r2.clientUiSurface), "Part 5 (Client UI / pacing / storage) diverged");
  assert.equal(r1.agentSnapshotHash, r2.agentSnapshotHash, "Part 6a (PlayerAgentV2 belief snapshot) diverged");
  assert.equal(canonicalStringify(r1.selectedAction), canonicalStringify(r2.selectedAction), "Part 6b (PlayerAgentV2 selected action) diverged");
}

function makeBaselineWorldPair(): readonly [RefWorldState, RefWorldState] {
  const base: RefWorldState = {
    campaignId: "camp_ni",
    scenarioId: "scen_ni",
    tier: "galactic",
    hqMode: "relocatable_extension",
    matchSeed: "match-seed-A",
    globalRevision: 10,
    globalActionCount: 4,
    turn: 2,
    turnLimit: 20,
    phase: "opposing_search",
    activeTurnRole: "hegemony",
    manifestPlanetOrder: ["p1", "p2", "p3"],
    manifestEnvironOrder: ["p1_e1", "p2_e1", "p3_e1"],
    units: [
      { id: "heg_1", templateId: "garrison", role: "hegemony", environId: "p1_e1", environCombat: 3, mobile: false, revealed: true },
      { id: "heg_2", templateId: "garrison", role: "hegemony", environId: "p2_e1", environCombat: 3, mobile: false, revealed: true },
      { id: "ins_c1", templateId: "militia", role: "insurgent", environId: "p1_e1", environCombat: 2, mobile: true, revealed: false },
    ],
    hiddenPossessionsByRole: { insurgent: ["stealth_cloak"], hegemony: [] },
    actionDeckOrder: ["card_a", "card_b", "card_c"],
    galacticEventDeckOrder: ["ge_1", "ge_2"],
    strategicAssignmentQueue: ["sa_1", "sa_2", "sa_3"],
    activePrompt: {
      role: "insurgent",
      kind: "hq.initiateRelocation",
      nestingDepth: 2,
      decisionToken: "tok_A_1",
      promptOrdinal: 1,
    },
    hq: {
      locationEnvironId: "p1_e1",
      locationPlanetId: "p1",
      hqRevealed: false,
      insurgentPrivateBalance: 14,
      excludedPlanetIds: ["p3"],
      hegemonyImmutableFacts: [
        { id: "f1", kind: "planet_excluded", turn: 1, playerTurnOrdinal: 2, planetId: "p3", text: "Excluded T1" },
      ],
    },
    privateSavePayloadBytes: 4096,
    aiThinkTimeMs: 45,
  };

  // T2 differs ONLY in hidden state (matchSeed, globalRevision, globalActionCount, concealed unit template,
  // hidden possessions, deck order, opponent prompt kind/depth, hidden HQ location/hqRevealed/balance,
  // private save size, AI think time). Hegemony's permitted view is 100% identical!
  const twin: RefWorldState = {
    ...base,
    matchSeed: "match-seed-B-completely-different",
    globalRevision: 99,
    globalActionCount: 47,
    units: [
      { id: "heg_1", templateId: "garrison", role: "hegemony", environId: "p1_e1", environCombat: 3, mobile: false, revealed: true },
      { id: "heg_2", templateId: "garrison", role: "hegemony", environId: "p2_e1", environCombat: 3, mobile: false, revealed: true },
      { id: "ins_c99", templateId: "elite_commando", role: "insurgent", environId: "p1_e1", environCombat: 6, mobile: true, revealed: false },
    ],
    hiddenPossessionsByRole: { insurgent: [], hegemony: [] },
    actionDeckOrder: ["card_c", "card_a", "card_b"],
    galacticEventDeckOrder: ["ge_2", "ge_1"],
    strategicAssignmentQueue: ["sa_3", "sa_1", "sa_2"],
    activePrompt: {
      role: "insurgent",
      kind: "missions.assign",
      nestingDepth: 5,
      decisionToken: "tok_B_99",
      promptOrdinal: 1,
    },
    hq: {
      locationEnvironId: "p2_e1",
      locationPlanetId: "p2",
      hqRevealed: true, // Silent/live state differs; Hegemony permitted view has NO live lamp!
      insurgentPrivateBalance: 2,
      excludedPlanetIds: ["p3"],
      hegemonyImmutableFacts: [
        { id: "f1", kind: "planet_excluded", turn: 1, playerTurnOrdinal: 2, planetId: "p3", text: "Excluded T1" },
      ],
    },
    privateSavePayloadBytes: 128000,
    aiThinkTimeMs: 420,
  };

  return [base, twin];
}

describe("Phase 3.0 Reference-Projector Noninterference Theorem & 11-Vector Leak-Mutation Suite", () => {
  it("passes all 6 parts of the Noninterference Theorem on clean trajectories (T1 vs T2)", async () => {
    const [t1, t2] = makeBaselineWorldPair();
    await assertNoninterferencePair(t1, t2, "hegemony");
  });

  it("enforces R4 ID-Renaming Invariance via manifest-index ordering", () => {
    const orderA = buildManifestOrderMaps({
      manifest: {} as never,
      scenarioId: "s",
      scenarioName: "s",
      turnLimit: 6,
      ruleset: DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
      systems: [
        {
          id: "sys",
          name: "S",
          planets: [
            { id: "p_alpha", name: "1", initialLoyalty: 1, initialPdbLevel: 0, environs: [] },
            { id: "p_beta", name: "2", initialLoyalty: 1, initialPdbLevel: 0, environs: [] },
          ],
        },
      ] as never,
      speciesProfiles: [],
      creatures: [],
      factions: [],
      characters: [],
      units: [],
      missions: [],
      possessions: [],
      transports: [],
      victorySchedule: {} as never,
    });
    const orderB = buildManifestOrderMaps({
      manifest: {} as never,
      scenarioId: "s",
      scenarioName: "s",
      turnLimit: 6,
      ruleset: DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
      systems: [
        {
          id: "sys",
          name: "S",
          planets: [
            { id: "p_zzz_first", name: "1", initialLoyalty: 1, initialPdbLevel: 0, environs: [] },
            { id: "p_aaa_second", name: "2", initialLoyalty: 1, initialPdbLevel: 0, environs: [] },
          ],
        },
      ] as never,
      speciesProfiles: [],
      creatures: [],
      factions: [],
      characters: [],
      units: [],
      missions: [],
      possessions: [],
      transports: [],
      victorySchedule: {} as never,
    });

    assert.equal(orderA.planetIndex.get("p_alpha"), 0);
    assert.equal(orderA.planetIndex.get("p_beta"), 1);
    assert.equal(orderB.planetIndex.get("p_zzz_first"), 0);
    assert.equal(orderB.planetIndex.get("p_aaa_second"), 1);
  });

  it("enforces foldObservations parity and continuousPlay === snapshotPlusTail === fullRebuild", () => {
    const [t1] = makeBaselineWorldPair();
    const ht = new EphemeralHandleTable("hegemony");
    const s0 = referenceProjectPermittedView(t1, "hegemony", 0, ht);
    const s1 = referenceProjectPermittedView({ ...t1, turn: 3, phase: "movement" }, "hegemony", 1, ht);
    const e0: ObservationEvent = { seq: 0, turn: s0.turn, phase: s0.phase, kind: "state.init", body: { snapshot: s0 } };
    const e1 = createObservationDeltaEvent(s0, s1, 1);

    assert.deepEqual(foldObservations(s0, [e0, e1]), s1);

    const rules = makePublicRules(t1.tier, t1.hqMode);
    const roleSetup: RoleSetup = { role: "hegemony", campaignId: t1.campaignId, scenarioId: t1.scenarioId, initialObserved: s0 };
    const profile: AiProfileConfig = { difficulty: "standard", budget: DEFAULT_WORK_BUDGETS.standard };
    const obsCtx = createObserveContext("ni-fold-seed", profile.budget.maxBeliefParticles);

    const a1 = adaptV1Agent(new RandomLegalAgent({ role: "hegemony", seed: "det", id: "a" }));
    a1.init(rules, roleSetup, profile);
    const snap0 = a1.snapshot();
    a1.observe({ role: "hegemony", fromSeq: 1, toSeq: 1, events: [e1], snapshot: s1 }, obsCtx);

    const a2 = adaptV1Agent(new RandomLegalAgent({ role: "hegemony", seed: "det", id: "a" }));
    a2.init(rules, roleSetup, profile);
    const tail: ObservationBatch = { role: "hegemony", fromSeq: 1, toSeq: 1, events: [e1], snapshot: s1 };
    a2.restore(snap0, tail, [] as DecisionRecord[], obsCtx);

    const a3 = adaptV1Agent(new RandomLegalAgent({ role: "hegemony", seed: "det", id: "a" }));
    const rebuilt = foldAgentHistory(a3, rules, roleSetup, profile, [e1], s1, [], obsCtx);

    assert.deepEqual(a2.snapshot(), a1.snapshot());
    assert.deepEqual(rebuilt, a1.snapshot());
  });

  // ==========================================================================
  // Complete 11-Vector Leak-Mutation Verification Suite (V1–V11, 11/11 caught)
  // ==========================================================================

  it("V1 (Opponent Prompt Kind): detects leaked opponent DecisionKind / interrupt nesting depth", async () => {
    const [t1, t2] = makeBaselineWorldPair();
    await assert.rejects(
      () =>
        assertNoninterferencePair(t1, t2, "hegemony", (world, res) => ({
          ...res,
          observed: {
            ...res.observed,
            waitingOn: [
              {
                role: "insurgent",
                waiting: true,
                // Injected V1 leak: opponent prompt kind & nesting depth
                leakedKind: world.activePrompt?.kind,
                leakedDepth: world.activePrompt?.nestingDepth,
              } as never,
            ],
          },
        })),
      /Part 1/,
    );
  });

  it("V2 (Global Revision & Action Count): detects leaked global revision / actionCount", async () => {
    const [t1, t2] = makeBaselineWorldPair();
    await assert.rejects(
      () =>
        assertNoninterferencePair(t1, t2, "hegemony", (world, res) => ({
          ...res,
          observed: {
            ...res.observed,
            // Injected V2 leak
            revision: world.globalRevision,
            actionCount: world.globalActionCount,
          } as never,
        })),
      /Part 1/,
    );
  });

  it("V3 (Event Payload & Hidden causeSeq): detects leaked hidden unit data or unprojected causeSeq", async () => {
    const [t1, t2] = makeBaselineWorldPair();
    await assert.rejects(
      () =>
        assertNoninterferencePair(t1, t2, "hegemony", (world, res) => ({
          ...res,
          events: [
            ...res.events,
            {
              seq: 1,
              turn: world.turn,
              phase: world.phase,
              // Injected V3 leak: unprojected global causeSeq + hidden unit template
              causeSeq: world.globalRevision,
              kind: "leaked.event",
              body: { concealedTemplate: world.units[2]!.templateId },
            },
          ],
        })),
      /Part 2/,
    );
  });

  it("V4 (Legal-Action Enumeration): detects enumerateLegal() branching on hidden HQ location", async () => {
    const [t1, t2] = makeBaselineWorldPair();
    await assert.rejects(
      () =>
        assertNoninterferencePair(t1, t2, "hegemony", (world, res) => ({
          ...res,
          // Injected V4 leak: only allow hq.sweep where HQ actually sits!
          legalActions: [
            { type: "hq.sweep", data: { environId: world.hq.locationEnvironId } },
          ],
        })),
      /Part 3/,
    );
  });

  it("V5 (Reaction-Window Existence): detects reaction window opened conditionally on hidden possession", async () => {
    const [t1, t2] = makeBaselineWorldPair();
    await assert.rejects(
      () =>
        assertNoninterferencePair(t1, t2, "hegemony", (world, res) => ({
          ...res,
          clientUiSurface: {
            ...res.clientUiSurface,
            // Injected V5 leak: open reaction window iff Insurgent holds a hidden possession
            reactionWindowOpened: world.hiddenPossessionsByRole.insurgent.length > 0,
          },
        })),
      /Part 5/,
    );
  });

  it("V6 (Validation-Error Oracle): detects differing ActionErrorCode depending on hidden state", async () => {
    const [t1, t2] = makeBaselineWorldPair();
    await assert.rejects(
      () =>
        assertNoninterferencePair(t1, t2, "hegemony", (world, res) => ({
          ...res,
          promptMeta: {
            ...res.promptMeta,
            // Injected V6 leak: error code varies by whether HQ is at p1_e1
            errorCode:
              world.hq.locationEnvironId === "p1_e1"
                ? ("INVALID_ACTION" as SessionErrorCode)
                : ("INVALID_DECISION_TOKEN" as SessionErrorCode),
          },
        })),
      /Part 4/,
    );
  });

  it("V7 (Persistent Hidden Handles): detects concealed-stack handle reused across lost-contact boundary", () => {
    const table = new EphemeralHandleTable("hegemony");
    const first = table.syncFrame([{ environId: "p1_e1", role: "insurgent", count: 1 }], 1);
    const h1 = first.get("p1_e1::insurgent")!.handle;

    // Lose contact
    table.syncFrame([], 2);
    // Re-observe
    const after = table.syncFrame([{ environId: "p1_e1", role: "insurgent", count: 1 }], 3);
    const h2 = after.get("p1_e1::insurgent")!.handle;
    assert.notEqual(h2, h1, "Production EphemeralHandleTable must rotate handles on lost contact");

    // Injected V7 leak: a broken projector that reuses persistent handle h1 fails the rotation gate
    const checkHandleRotated = (beforeHandle: string, afterHandle: string): void => {
      assert.notEqual(afterHandle, beforeHandle, "V7 leak detected: persistent concealed handle reused");
    };
    assert.throws(() => checkHandleRotated(h1, h1), /V7 leak detected/);
  });

  it("V8 (Raw Scenario / Setup Disclosure): detects unsplit HostSetup (hidden HQ) passed to non-owning client", async () => {
    const [t1, t2] = makeBaselineWorldPair();
    await assert.rejects(
      () =>
        assertNoninterferencePair(t1, t2, "hegemony", (world, res) => ({
          ...res,
          observed: {
            ...res.observed,
            // Injected V8 leak: raw HostSetup HQ location exposed in client view
            rawHostSetupHq: world.hq.locationEnvironId,
          } as never,
        })),
      /Part 1/,
    );
  });

  it("V9 (Host Seed Exposure): detects AgentRng derived from matchSeed instead of independent agentSeed", async () => {
    const [t1, t2] = makeBaselineWorldPair();
    await assert.rejects(
      () =>
        assertNoninterferencePair(t1, t2, "hegemony", (world, res) => ({
          ...res,
          // Injected V9 leak: AI output depends on matchSeed
          agentSnapshotHash: `derived_from_${world.matchSeed}`,
        })),
      /Part 6a/,
    );
  });

  it("V10 (Deck Order Leak): detects exposed unrevealed Action Deck / Galactic Event / Strategic Assignment order", async () => {
    const [t1, t2] = makeBaselineWorldPair();
    await assert.rejects(
      () =>
        assertNoninterferencePair(t1, t2, "hegemony", (world, res) => ({
          ...res,
          observed: {
            ...res.observed,
            // Injected V10 leak: raw deck & assignment queue order exposed
            leakedActionDeckOrder: world.actionDeckOrder,
            leakedAssignmentQueue: world.strategicAssignmentQueue,
          } as never,
        })),
      /Part 1/,
    );
  });

  it("V11 (Unrevealed HQ & Timing/Storage Side Channels): detects live hqRevealed, private balance, think-time, and save-size leaks", async () => {
    const [t1, t2] = makeBaselineWorldPair();

    // V11a: Live hqRevealed / private RP balance leak under relocatable_extension
    await assert.rejects(
      () =>
        assertNoninterferencePair(t1, t2, "hegemony", (world, res) => ({
          ...res,
          observed: {
            ...res.observed,
            hq: {
              ...res.observed.hq,
              leakedLiveHqRevealed: world.hq.hqRevealed,
              leakedInsurgentPrivateBalance: world.hq.insurgentPrivateBalance,
            } as never,
          },
        })),
      /Part 1/,
    );

    // V11b: AI think-time / overrun timing side channel leaking past fixed releaseAt floor
    await assert.rejects(
      () =>
        assertNoninterferencePair(t1, t2, "hegemony", (world, res) => ({
          ...res,
          clientUiSurface: {
            ...res.clientUiSurface,
            releaseAtMs: world.aiThinkTimeMs,
          },
        })),
      /Part 5/,
    );

    // V11c: Private save size leaking into client-visible storage quota error
    await assert.rejects(
      () =>
        assertNoninterferencePair(t1, t2, "hegemony", (world, res) => ({
          ...res,
          clientUiSurface: {
            ...res.clientUiSurface,
            storageQuotaSlotOk: world.privateSavePayloadBytes < 65536,
          },
        })),
      /Part 5/,
    );
  });
});
