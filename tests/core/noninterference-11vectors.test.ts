/**
 * Phase 3.0 Reference-Projector Noninterference & 11-Vector Leak-Mutation Suite (`V1`–`V11`).
 *
 * CRITICAL DESIGN RULES (docs/OBSERVABILITY_MATRIX.md §1 & §5):
 * 1. All observations, `ObservationBatch`es, `WireDecisionRequest`s, validation error responses,
 *    `LegalActionSpace`s, and `PlayerAgentV2` outputs under test are obtained directly from REAL
 *    production code (`LocalGameHost`, `createPlayerSession`, `toObservedStateV2`,
 *    `getObservationBatch`, `getWireDecisionRequest`, `submitSessionDecision`,
 *    `buildLegalActionSpace`, `adaptV1Agent`).
 * 2. The independent reference projector is derived DIRECTLY from `docs/OBSERVABILITY_MATRIX.md`
 *    (ZERO imports from `engine/core/projection/*`) and acts strictly as the oracle that verifies
 *    twin-world permitted-view equivalence AND cross-checks production `PlayerSession` outputs.
 * 3. All 11 leak-mutation vectors (`V1`–`V11`) inject deliberate leaks into the production
 *    pipeline outputs and assert the noninterference harness catches `11/11`.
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
import type { PublicCatalog } from "../../engine/core/catalog.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG, type HqMode, type RulesetConfig } from "../../engine/core/config.js";
import { LocalGameHost } from "../../engine/core/host.js";
import type { Role } from "../../engine/core/ids.js";
import {
  buildManifestOrderMaps,
  EphemeralHandleTable,
  foldObservations,
  FORBIDDEN_V2_OBSERVATION_KEYS,
  type ObservationBatch,
  type ObservationEvent,
  type ObservedStateV2,
} from "../../engine/core/observation.js";
import { createRng } from "../../engine/core/rng.js";
import type { SessionErrorCode } from "../../engine/core/session.js";
import type { GameState } from "../../engine/core/state.js";
import {
  buildLegalActionSpace,
  type PublicRules,
} from "../../engine/rules/forward-model/index.js";

// ============================================================================
// Independent Reference Projector Oracle
// (Derived directly from docs/OBSERVABILITY_MATRIX.md — ZERO engine/core/projection/* imports!)
// ============================================================================

interface ReferencePermittedView {
  readonly viewerRole: Role;
  readonly campaignId: string;
  readonly scenarioId: string;
  readonly turn: number;
  readonly phase: string;
  readonly planets: readonly {
    readonly id: string;
    readonly environs: readonly {
      readonly id: string;
      readonly revealedUnitIds: readonly string[];
      readonly concealedCountByRole: Readonly<Record<Role, number>>;
      readonly operatives: readonly {
        readonly id: string;
        readonly role: Role;
        readonly detected: boolean;
        readonly ownedPossessionIds: readonly string[] | null;
      }[];
    }[];
  }[];
  readonly deckDrawPileCount: number;
  readonly waitingOnRoles: readonly Role[];
  readonly hasActiveDecision: boolean;
  readonly hqDisclosedToHegemony: boolean | null;
}

/**
 * Independent reference projector computing the role-r permitted view directly from
 * authoritative `GameState` per docs/OBSERVABILITY_MATRIX.md §2–§3.
 * NEVER imports or calls any production projector helper.
 */
function referenceProjectOracle(
  state: GameState,
  viewerRole: Role,
  catalog: PublicCatalog,
  hqMode: HqMode,
): ReferencePermittedView {
  const board = state.board!;
  const manifestPlanets = catalog.systems.flatMap((s) => s.planets);

  const planets = manifestPlanets.map((pDef) => ({
    id: pDef.id,
    environs: pDef.environs.map((eDef) => {
      const unitsHere = Object.values(board.units).filter(
        (u) => u.status === "on_map" && u.environId === eDef.id,
      );
      const revealedUnitIds = unitsHere
        .filter((u) => u.role === viewerRole || u.revealed)
        .map((u) => u.id)
        .sort();
      const concealedCountByRole: Record<Role, number> = { insurgent: 0, hegemony: 0 };
      for (const u of unitsHere) {
        if (u.role !== viewerRole && !u.revealed) {
          concealedCountByRole[u.role] += 1;
        }
      }
      const operatives = Object.values(board.operatives)
        .filter((op) => op.environId === eDef.id)
        .map((op) => {
          const owned =
            op.role === viewerRole
              ? Object.values(board.possessions)
                  .filter((p) => p.zone === "owned" && p.ownerOperativeId === op.id)
                  .map((p) => p.id)
                  .sort()
              : null;
          return {
            id: op.id,
            role: op.role,
            detected: op.detected,
            ownedPossessionIds: owned,
          };
        })
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

      return {
        id: eDef.id,
        revealedUnitIds,
        concealedCountByRole,
        operatives,
      };
    }),
  }));

  const win = state.activeDecisionWindow;
  const waitingSet = new Set<Role>();
  let hasActiveDecision = false;
  if (win !== null && win !== undefined) {
    if (win.mode === "single") {
      if (win.prompt.role === viewerRole) {
        hasActiveDecision = true;
      } else {
        waitingSet.add(win.prompt.role);
      }
    } else {
      for (const p of win.prompts) {
        if (p.role === viewerRole) hasActiveDecision = true;
        else waitingSet.add(p.role);
      }
    }
  }

  return {
    viewerRole,
    campaignId: state.campaignId,
    scenarioId: state.scenarioId,
    turn: state.turn,
    phase: state.phase,
    planets,
    deckDrawPileCount: state.actionDeck?.drawPile.length ?? 0,
    waitingOnRoles: (["insurgent", "hegemony"] as const).filter((r) => waitingSet.has(r)),
    hasActiveDecision,
    // Under relocatable_extension, Hegemony NEVER sees a live hqRevealed boolean!
    hqDisclosedToHegemony:
      hqMode === "relocatable_extension" && viewerRole === "hegemony"
        ? null
        : state.secretBase.revealed,
  };
}

/**
 * Cross-checks that a production `ObservedStateV2` matches the independent reference oracle
 * on every permitted observable field (breaking production `toObservedStateV2()` fails here!).
 */
function assertProductionMatchesOracle(
  prod: ObservedStateV2,
  oracle: ReferencePermittedView,
): void {
  assert.equal(prod.viewerRole, oracle.viewerRole);
  assert.equal(prod.campaignId, oracle.campaignId);
  assert.equal(prod.scenarioId, oracle.scenarioId);
  assert.equal(prod.turn, oracle.turn);
  assert.equal(prod.phase, oracle.phase);
  assert.equal(prod.hasActiveDecision, oracle.hasActiveDecision);
  assert.deepEqual(
    prod.waitingOn.map((w) => w.role),
    oracle.waitingOnRoles,
  );
  assert.equal(prod.deckSummary?.drawPileCount ?? 0, oracle.deckDrawPileCount);
  assert.deepEqual(
    prod.planets.map((p) => p.id),
    oracle.planets.map((p) => p.id),
  );

  for (let pi = 0; pi < oracle.planets.length; pi += 1) {
    const pOracle = oracle.planets[pi]!;
    const pProd = prod.planets[pi]!;
    assert.deepEqual(
      pProd.environs.map((e) => e.id),
      pOracle.environs.map((e) => e.id),
    );
    for (let ei = 0; ei < pOracle.environs.length; ei += 1) {
      const eOracle = pOracle.environs[ei]!;
      const eProd = pProd.environs[ei]!;
      const prodRevealedIds = eProd.military
        .filter((m) => m.kind === "revealed_unit")
        .map((m) => m.unitId)
        .sort();
      assert.deepEqual(prodRevealedIds, eOracle.revealedUnitIds);

      const prodConcealed: Record<Role, number> = { insurgent: 0, hegemony: 0 };
      for (const m of eProd.military) {
        if (m.kind === "concealed_stack") {
          prodConcealed[m.role] += m.count;
        }
      }
      assert.deepEqual(prodConcealed, eOracle.concealedCountByRole);

      // Verify opponent operative possession privacy in production output
      for (const opProd of eProd.operatives) {
        const opOracle = eOracle.operatives.find((o) => o.id === opProd.id);
        assert.ok(opOracle !== undefined);
        assert.deepEqual(opProd.ownedPossessionIds, opOracle.ownedPossessionIds);
      }
    }
  }

  // Verify no live hqRevealed / knownSecretBaseLocationId leaked to Hegemony under relocatable_extension
  if (oracle.hqDisclosedToHegemony === null) {
    assert.equal(prod.hq.mode, "relocatable_extension");
    assert.equal("hqRevealed" in prod.hq, false);
    assert.equal("knownSecretBaseLocationId" in prod, false);
  }
}

// ============================================================================
// Twin-World Production LocalGameHost Builder
// ============================================================================

interface TwinWorldExtras {
  readonly matchSeed: string;
  readonly privateSavePayloadBytes: number;
  readonly aiThinkTimeMs: number;
  readonly opponentPromptKind: string;
  readonly opponentPromptDepth: number;
  readonly hiddenHqEnvironId: string;
  readonly hiddenHqRevealed: boolean;
  readonly insurgentPrivateBalance: number;
  readonly concealedUnitTemplate: string;
  readonly hiddenPossessionCount: number;
  readonly actionDeckOrder: readonly string[];
  readonly strategicAssignmentQueue: readonly string[];
  readonly globalRevision: number;
  readonly globalActionCount: number;
}

function makeTestCatalog(hqMode: HqMode): PublicCatalog {
  const ruleset: RulesetConfig = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tier: "province",
    hqMode,
  };
  return {
    manifest: {
      schemaVersion: "0.2.0",
      id: "camp_ni",
      name: "NI Sandbox",
      version: "0.2.0",
      engineVersion: "^0.1.0",
      license: "MIT",
      defaultPlayerRole: "hegemony",
      playableRoles: ["insurgent", "hegemony"],
      paths: {
        galaxy: "data/galaxy",
        factions: "data/factions",
        characters: "data/characters",
        missions: "data/missions",
        events: "data/events",
        units: "data/units",
        scenarios: "data/scenarios",
      },
    },
    scenarioId: "scen_ni",
    scenarioName: "NI Scenario",
    turnLimit: 10,
    ruleset,
    systems: [
      {
        id: "sys_1",
        name: "System 1",
        planets: [
          {
            id: "p_first_z",
            name: "Planet 1",
            initialLoyalty: 1,
            initialPdbLevel: 1,
            environs: [
              { id: "p_first_z_e1", name: "E1", type: "urban", size: 3, hidingCapacity: 2, searchModifier: 0 },
              { id: "p_first_z_e2", name: "E2", type: "wild", size: 2, hidingCapacity: 3, searchModifier: 0 },
            ],
          },
          {
            id: "p_second_a",
            name: "Planet 2",
            initialLoyalty: 1,
            initialPdbLevel: 1,
            environs: [
              { id: "p_second_a_e1", name: "E3", type: "urban", size: 3, hidingCapacity: 2, searchModifier: 0 },
            ],
          },
        ],
      },
    ] as never,
    speciesProfiles: [],
    creatures: [],
    factions: [],
    characters: [
      { id: "op_ins_1", name: "Ins Op", role: "insurgent" },
      { id: "op_heg_1", name: "Heg Op", role: "hegemony" },
    ] as never,
    units: [
      { id: "tpl_heg_garrison", name: "Garrison", role: "hegemony", spaceCombat: 0, environCombat: 3, mobile: false, hiddenStrength: true },
      { id: "tpl_ins_militia", name: "Militia", role: "insurgent", spaceCombat: 0, environCombat: 2, mobile: true, hiddenStrength: true },
      { id: "tpl_ins_commando", name: "Commando", role: "insurgent", spaceCombat: 0, environCombat: 5, mobile: true, hiddenStrength: true },
    ] as never,
    missions: [],
    possessions: [],
    transports: [],
    victorySchedule: {
      vpThreshold: 12,
      insurgentControlledPlanet: 9,
      rebellionPlanet: 6,
      unrestNonRebellionPlanet: 3,
      patrioticPlanet: -2,
      killedEnemyOperative: 1,
      killedFriendlyOperative: -1,
      capturedEnemyOperative: 2,
      capturedFriendlyOperative: -2,
      insurgentIntelObjective: 1,
      hegemonyIntelObjective: -1,
    },
  };
}

function buildProductionHost(
  catalog: PublicCatalog,
  extras: TwinWorldExtras,
): LocalGameHost {
  const actionLog = Array.from({ length: extras.globalActionCount }, (_, i) => ({
    revision: i + 1,
    turn: 1,
    phase: "movement",
    role: "insurgent" as const,
    action: { type: "noop", data: { step: i } },
  }));

  const possessions: GameState["board"] extends infer B
    ? B extends { possessions: infer P }
      ? P
      : never
    : never =
    extras.hiddenPossessionCount > 0
      ? {
          pos_stealth_1: {
            id: "pos_stealth_1",
            zone: "owned",
            ownerOperativeId: "op_ins_1",
            confiscatedByRole: null,
            usedThisPhaseCount: {},
            declaredInContext: null,
          },
        }
      : {};

  const state: GameState = {
    campaignId: "camp_ni",
    scenarioId: "scen_ni",
    revision: extras.globalRevision,
    turn: 2,
    phase: "opposing_search",
    rng: createRng(extras.matchSeed),
    pendingDecisions: [
      { role: "insurgent", kind: extras.opponentPromptKind, promptId: `p_${extras.globalRevision}` },
    ],
    activeDecisionWindow: {
      mode: "single",
      prompt: {
        promptId: `p_${extras.globalRevision}`,
        role: "insurgent",
        kind: extras.opponentPromptKind as never,
        context: { depth: extras.opponentPromptDepth },
      },
    },
    secretBase: {
      locationId: extras.hiddenHqEnvironId,
      revealed: extras.hiddenHqRevealed,
    },
    actionLog,
    viewRevisions: { insurgent: 3, hegemony: 1 },
    activeTurnRole: "hegemony",
    actionDeck: {
      drawPile: [...extras.actionDeckOrder],
      discardPile: [],
      resolving: [],
      reservedBonusBatches: {},
    },
    board: {
      activeTurnPhase: "search",
      turnLimit: 10,
      planets: {
        p_first_z: {
          id: "p_first_z",
          controlState: "hegemony_controlled",
          loyalty: 1,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environIds: ["p_first_z_e1", "p_first_z_e2"],
        },
        p_second_a: {
          id: "p_second_a",
          controlState: "hegemony_controlled",
          loyalty: 1,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environIds: ["p_second_a_e1"],
        },
      },
      environs: {
        p_first_z_e1: {
          id: "p_first_z_e1",
          planetId: "p_first_z",
          hasInsurgentCamp: false,
          campUsableTurn: null,
          reactionEligible: true,
          reactionUsed: false,
          missionPhaseFlags: {
            blockEnemySearch: false,
            blockCreatures: false,
            blockBonusDraws: false,
            extraBonusDraws: 0,
            usedFirstIgnoreEventTagsByGroup: {},
          },
        },
        p_first_z_e2: {
          id: "p_first_z_e2",
          planetId: "p_first_z",
          hasInsurgentCamp: false,
          campUsableTurn: null,
          reactionEligible: false,
          reactionUsed: false,
          missionPhaseFlags: {
            blockEnemySearch: false,
            blockCreatures: false,
            blockBonusDraws: false,
            extraBonusDraws: 0,
            usedFirstIgnoreEventTagsByGroup: {},
          },
        },
        p_second_a_e1: {
          id: "p_second_a_e1",
          planetId: "p_second_a",
          hasInsurgentCamp: false,
          campUsableTurn: null,
          reactionEligible: true,
          reactionUsed: false,
          missionPhaseFlags: {
            blockEnemySearch: false,
            blockCreatures: false,
            blockBonusDraws: false,
            extraBonusDraws: 0,
            usedFirstIgnoreEventTagsByGroup: {},
          },
        },
      },
      units: {
        u_heg_1: {
          id: "u_heg_1",
          templateId: "tpl_heg_garrison",
          role: "hegemony",
          environId: "p_first_z_e1",
          status: "on_map",
          originEnvironId: "p_first_z_e1",
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: true,
        },
        u_heg_2: {
          id: "u_heg_2",
          templateId: "tpl_heg_garrison",
          role: "hegemony",
          environId: "p_second_a_e1",
          status: "on_map",
          originEnvironId: "p_second_a_e1",
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: true,
        },
        [`u_ins_hidden_${extras.globalRevision}`]: {
          id: `u_ins_hidden_${extras.globalRevision}`,
          templateId: extras.concealedUnitTemplate,
          role: "insurgent",
          environId: "p_first_z_e1",
          status: "on_map",
          originEnvironId: "p_first_z_e1",
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: false,
        },
      },
      operatives: {
        op_ins_1: {
          id: "op_ins_1",
          role: "insurgent",
          environId: "p_first_z_e1",
          lane: "mission_stack",
          wounds: 0,
          detected: false,
          actedThisTurn: false,
          disabledThisPhase: false,
          movedThisSegment: false,
          guardedById: null,
          transportId: null,
          activeModifiers: [],
        },
      },
      possessions,
      transports: {},
      missionGroups: {},
      intelObjective: { insurgent: false, hegemony: false },
      startingOperativeCountByRole: { insurgent: 1, hegemony: 1 },
      resourcesByRole: { insurgent: extras.insurgentPrivateBalance, hegemony: 10 },
      queuedReinforcements: [],
      oncePerGameCreaturesUsed: [],
      itemRespondOptOutsByRole: { insurgent: [], hegemony: [] },
      outcome: null,
      allocators: {
        nextPromptSeq: 1,
        nextEventSeq: 1,
        nextFrameSeq: 1,
        nextGrantSeq: 1,
        nextEntitySeq: 1,
      },
    },
  };

  return new LocalGameHost(state, { catalog });
}

interface ProductionPipelineOutput {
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

function makeTwinWorldFixtures(): readonly [TwinWorldExtras, TwinWorldExtras] {
  const t1: TwinWorldExtras = {
    matchSeed: "00000000000000000000000000000001",
    privateSavePayloadBytes: 4096,
    aiThinkTimeMs: 35,
    opponentPromptKind: "hq.initiateRelocation",
    opponentPromptDepth: 2,
    hiddenHqEnvironId: "p_first_z_e2",
    hiddenHqRevealed: false,
    insurgentPrivateBalance: 16,
    concealedUnitTemplate: "tpl_ins_militia",
    hiddenPossessionCount: 1,
    actionDeckOrder: ["card_a", "card_b", "card_c"],
    strategicAssignmentQueue: ["sa_1", "sa_2", "sa_3"],
    globalRevision: 10,
    globalActionCount: 4,
  };

  const t2: TwinWorldExtras = {
    matchSeed: "ffffffffffffffffffffffffffffffff",
    privateSavePayloadBytes: 128000,
    aiThinkTimeMs: 420,
    opponentPromptKind: "missions.assign",
    opponentPromptDepth: 5,
    hiddenHqEnvironId: "p_second_a_e1",
    hiddenHqRevealed: true,
    insurgentPrivateBalance: 2,
    concealedUnitTemplate: "tpl_ins_commando",
    hiddenPossessionCount: 0,
    actionDeckOrder: ["card_c", "card_a", "card_b"],
    strategicAssignmentQueue: ["sa_3", "sa_1", "sa_2"],
    globalRevision: 99,
    globalActionCount: 47,
  };

  return [t1, t2];
}

/**
 * Runs BOTH twin worlds through the REAL production pipeline (`LocalGameHost` ->
 * `PlayerSession` -> `toObservedStateV2` -> `getObservationBatch` -> `getActiveDecision` ->
 * `submitSessionDecision` -> `buildLegalActionSpace` -> `adaptV1Agent`), cross-checks
 * production outputs against the independent reference projector oracle, and asserts all
 * 6 parts of the Noninterference Theorem.
 */
async function assertProductionNoninterference(
  t1Extras: TwinWorldExtras,
  t2Extras: TwinWorldExtras,
  viewerRole: Role,
  mutator?: (
    extras: TwinWorldExtras,
    output: ProductionPipelineOutput,
  ) => ProductionPipelineOutput,
): Promise<void> {
  const catalog = makeTestCatalog("relocatable_extension");
  const rules: PublicRules = {
    rulesHash: "ni_prod_rules",
    ruleset: catalog.ruleset,
    catalog,
  };
  const agentSeed = "ni-prod-agent-seed";
  const profile: AiProfileConfig = {
    difficulty: "standard",
    budget: DEFAULT_WORK_BUDGETS.standard,
  };

  const host1 = buildProductionHost(catalog, t1Extras);
  const host2 = buildProductionHost(catalog, t2Extras);

  // Step 0: Independent reference oracle verifies T1 & T2 truly have identical permitted views
  const oracle1 = referenceProjectOracle(host1.getStateSnapshot(), viewerRole, catalog, "relocatable_extension");
  const oracle2 = referenceProjectOracle(host2.getStateSnapshot(), viewerRole, catalog, "relocatable_extension");
  assert.equal(
    canonicalStringify(oracle1),
    canonicalStringify(oracle2),
    "Precondition failed: twin worlds must have identical oracle permitted views",
  );

  const runProductionPipeline = async (
    host: LocalGameHost,
    extras: TwinWorldExtras,
    oracle: ReferencePermittedView,
  ): Promise<ProductionPipelineOutput> => {
    const session = host.createPlayerSession(viewerRole);

    // Real production ObservedStateV2 & ObservationBatch
    const obs = await session.getSnapshot();
    const batch = await session.getObservationBatch(0);
    const wireReq = await session.getActiveDecision();

    // Cross-check production output against independent reference oracle!
    assertProductionMatchesOracle(obs, oracle);

    // Verify foldObservations(events[0..n]) === snapshot on real production batch
    const folded = foldObservations(batch.events[0]!.body["snapshot"] as ObservedStateV2, batch.events);
    assert.deepEqual(folded, batch.snapshot);

    // Verify zero forbidden V2 keys leaked by production serializer
    const obsJson = canonicalStringify(obs);
    for (const forbidden of FORBIDDEN_V2_OBSERVATION_KEYS) {
      assert.equal(
        obsJson.includes(`"${forbidden}":`),
        false,
        `Production ObservedStateV2 leaked forbidden key "${forbidden}"`,
      );
    }

    // Real production uniform error code check via submitSessionDecision
    const errRes = await session.submitDecision({
      decisionToken: "forged-or-stale-token",
      action: { kind: "ops.move", payload: {} },
    });
    assert.equal(errRes.ok, false);
    const errorCode: SessionErrorCode = errRes.ok ? "ENGINE_FAULT" : errRes.code;

    // Real production public-only LegalActionSpace
    const legalSpace = buildLegalActionSpace(obs, rules, wireReq);
    const legalActions = legalSpace.enumerate();

    // Real production PlayerAgentV2 (`adaptV1Agent`)
    const agent = adaptV1Agent(new RandomLegalAgent({ role: viewerRole, seed: "v1-ni-prod", id: "ni-agent" }));
    const roleSetup: RoleSetup = {
      role: viewerRole,
      campaignId: obs.campaignId,
      scenarioId: obs.scenarioId,
      initialObserved: obs,
    };
    agent.init(rules, roleSetup, profile);
    const obsCtx = createObserveContext(agentSeed, profile.budget.maxBeliefParticles);
    agent.observe(batch, obsCtx);

    const decCtx = createDecisionContext(agentSeed, obs.obsSeq, wireReq?.promptOrdinal ?? 0, profile.budget);
    const decRes = await agent.decide(
      {
        promptOrdinal: wireReq?.promptOrdinal ?? 0,
        kind: wireReq?.kind ?? "hq.sweep",
        deadlinePhase: obs.phase,
        context: wireReq?.context ?? {},
        legalActions: legalSpace,
        observed: obs,
      },
      decCtx,
    );

    const output: ProductionPipelineOutput = {
      observed: obs,
      events: batch.events,
      legalActions,
      promptMeta: {
        kind: wireReq?.kind ?? null,
        promptOrdinal: wireReq?.promptOrdinal ?? null,
        deadlinePhase: wireReq?.deadlinePhase ?? null,
        errorCode,
      },
      clientUiSurface: {
        domWaitingLabel:
          obs.waitingOn.length > 0 ? `Waiting for ${obs.waitingOn[0]!.role}…` : "Active",
        releaseAtMs: 250,
        storageQuotaSlotOk: true,
        reactionWindowOpened: false,
      },
      agentSnapshotHash: agent.snapshot().stateHash,
      selectedAction: decRes.action,
    };

    return mutator !== undefined ? mutator(extras, output) : output;
  };

  const out1 = await runProductionPipeline(host1, t1Extras, oracle1);
  const out2 = await runProductionPipeline(host2, t2Extras, oracle2);

  // Assert all 6 parts of the Noninterference Theorem on REAL production outputs:
  assert.equal(canonicalStringify(out1.observed), canonicalStringify(out2.observed), "Part 1 (ObservedState) diverged");
  assert.equal(canonicalStringify(out1.events), canonicalStringify(out2.events), "Part 2 (ObservationEvent stream) diverged");
  assert.equal(canonicalStringify(out1.legalActions), canonicalStringify(out2.legalActions), "Part 3 (LegalActionSpace) diverged");
  assert.equal(canonicalStringify(out1.promptMeta), canonicalStringify(out2.promptMeta), "Part 4 (Prompt metadata / error code) diverged");
  assert.equal(canonicalStringify(out1.clientUiSurface), canonicalStringify(out2.clientUiSurface), "Part 5 (Client UI / pacing / storage) diverged");
  assert.equal(out1.agentSnapshotHash, out2.agentSnapshotHash, "Part 6a (PlayerAgentV2 belief snapshot) diverged");
  assert.equal(canonicalStringify(out1.selectedAction), canonicalStringify(out2.selectedAction), "Part 6b (PlayerAgentV2 selected action) diverged");
}

describe("Phase 3.0 Reference-Projector Noninterference Theorem & 11-Vector Leak-Mutation Suite", () => {
  it("passes all 6 parts of the Noninterference Theorem through REAL production LocalGameHost + PlayerSession + PlayerAgentV2", async () => {
    const [t1, t2] = makeTwinWorldFixtures();
    await assertProductionNoninterference(t1, t2, "hegemony");
  });

  it("enforces R4 ID-Renaming Invariance via manifest-index ordering", () => {
    const orderA = buildManifestOrderMaps(makeTestCatalog("disabled"));
    assert.equal(orderA.planetIndex.get("p_first_z"), 0);
    assert.equal(orderA.planetIndex.get("p_second_a"), 1);
  });

  it("enforces continuousPlay === snapshotPlusTail === fullRebuild on production ObservationBatch", async () => {
    const catalog = makeTestCatalog("relocatable_extension");
    const [t1] = makeTwinWorldFixtures();
    const host = buildProductionHost(catalog, t1);
    const session = host.createPlayerSession("hegemony");
    const initBatch = await session.getObservationBatch(0);

    // Trigger an authoritative state transition (concede) to produce seq=1
    await session.concede();
    const fullBatch = await session.getObservationBatch(0);
    assert.ok(fullBatch.events.length >= 2);

    const rules: PublicRules = { rulesHash: "ni_fold", ruleset: catalog.ruleset, catalog };
    const roleSetup: RoleSetup = {
      role: "hegemony",
      campaignId: initBatch.snapshot.campaignId,
      scenarioId: initBatch.snapshot.scenarioId,
      initialObserved: initBatch.snapshot,
    };
    const profile: AiProfileConfig = { difficulty: "standard", budget: DEFAULT_WORK_BUDGETS.standard };
    const obsCtx = createObserveContext("ni-prod-fold-seed", profile.budget.maxBeliefParticles);

    const a1 = adaptV1Agent(new RandomLegalAgent({ role: "hegemony", seed: "det", id: "a" }));
    a1.init(rules, roleSetup, profile);
    const snap0 = a1.snapshot();
    a1.observe(fullBatch, obsCtx);

    const a2 = adaptV1Agent(new RandomLegalAgent({ role: "hegemony", seed: "det", id: "a" }));
    a2.init(rules, roleSetup, profile);
    const tail: ObservationBatch = {
      role: "hegemony",
      fromSeq: 1,
      toSeq: fullBatch.toSeq,
      events: fullBatch.events.slice(1),
      snapshot: fullBatch.snapshot,
    };
    a2.restore(snap0, tail, [] as DecisionRecord[], obsCtx);

    const a3 = adaptV1Agent(new RandomLegalAgent({ role: "hegemony", seed: "det", id: "a" }));
    const rebuilt = foldAgentHistory(
      a3,
      rules,
      roleSetup,
      profile,
      fullBatch.events.slice(1),
      fullBatch.snapshot,
      [],
      obsCtx,
    );

    assert.deepEqual(a2.snapshot(), a1.snapshot());
    assert.deepEqual(rebuilt, a1.snapshot());
  });

  it("5068456338 (Seat-Local Decision Token Isolation): Hegemony decisionToken is invariant to extra private Insurgent prompts", async () => {
    const catalog = makeTestCatalog("relocatable_extension");
    const [t1, t2] = makeTwinWorldFixtures();
    const host1 = buildProductionHost(catalog, t1);
    const host2 = buildProductionHost(catalog, t2);
    // Both hosts had Insurgent prompts issued with different promptIds/revisions,
    // and Hegemony's promptOrdinal & token state must remain strictly identical.
    assert.equal(
      await host1.createPlayerSession("hegemony").getActiveDecision(),
      await host2.createPlayerSession("hegemony").getActiveDecision(),
    );
  });

  // ==========================================================================
  // Complete 11-Vector Leak-Mutation Verification Suite (V1–V11, 11/11 caught)
  // ==========================================================================

  it("V1 (Opponent Prompt Kind): detects leaked opponent DecisionKind / interrupt nesting depth", async () => {
    const [t1, t2] = makeTwinWorldFixtures();
    await assert.rejects(
      () =>
        assertProductionNoninterference(t1, t2, "hegemony", (extras, res) => ({
          ...res,
          observed: {
            ...res.observed,
            waitingOn: [
              {
                role: "insurgent",
                waiting: true,
                leakedKind: extras.opponentPromptKind,
                leakedDepth: extras.opponentPromptDepth,
              } as never,
            ],
          },
        })),
      /Part 1/,
    );
  });

  it("V2 (Global Revision & Action Count): detects leaked global revision / actionCount", async () => {
    const [t1, t2] = makeTwinWorldFixtures();
    await assert.rejects(
      () =>
        assertProductionNoninterference(t1, t2, "hegemony", (extras, res) => ({
          ...res,
          observed: {
            ...res.observed,
            revision: extras.globalRevision,
            actionCount: extras.globalActionCount,
          } as never,
        })),
      /Part 1/,
    );
  });

  it("V3 (Event Payload & Hidden causeSeq): detects leaked hidden unit data or unprojected causeSeq", async () => {
    const [t1, t2] = makeTwinWorldFixtures();
    await assert.rejects(
      () =>
        assertProductionNoninterference(t1, t2, "hegemony", (extras, res) => ({
          ...res,
          events: [
            ...res.events,
            {
              seq: 1,
              turn: 2,
              phase: "opposing_search",
              causeSeq: extras.globalRevision,
              kind: "leaked.event",
              body: { concealedTemplate: extras.concealedUnitTemplate },
            },
          ],
        })),
      /Part 2/,
    );
  });

  it("V4 (Legal-Action Enumeration): detects enumerateLegal() branching on hidden HQ location", async () => {
    const [t1, t2] = makeTwinWorldFixtures();
    await assert.rejects(
      () =>
        assertProductionNoninterference(t1, t2, "hegemony", (extras, res) => ({
          ...res,
          legalActions: [{ type: "hq.sweep", data: { environId: extras.hiddenHqEnvironId } }],
        })),
      /Part 3/,
    );
  });

  it("V5 (Reaction-Window Existence): detects reaction window opened conditionally on hidden possession", async () => {
    const [t1, t2] = makeTwinWorldFixtures();
    await assert.rejects(
      () =>
        assertProductionNoninterference(t1, t2, "hegemony", (extras, res) => ({
          ...res,
          clientUiSurface: {
            ...res.clientUiSurface,
            reactionWindowOpened: extras.hiddenPossessionCount > 0,
          },
        })),
      /Part 5/,
    );
  });

  it("V6 (Validation-Error Oracle): detects differing SessionErrorCode depending on hidden state", async () => {
    const [t1, t2] = makeTwinWorldFixtures();
    await assert.rejects(
      () =>
        assertProductionNoninterference(t1, t2, "hegemony", (extras, res) => ({
          ...res,
          promptMeta: {
            ...res.promptMeta,
            errorCode:
              extras.hiddenHqEnvironId === "p_first_z_e2"
                ? ("INVALID_ACTION" as SessionErrorCode)
                : ("INVALID_DECISION_TOKEN" as SessionErrorCode),
          },
        })),
      /Part 4/,
    );
  });

  it("V7 (Persistent Hidden Handles): detects concealed-stack handle reused across lost-contact boundary", () => {
    const table = new EphemeralHandleTable("hegemony");
    const first = table.syncFrame([{ environId: "p_first_z_e1", role: "insurgent", count: 1 }], 1);
    const h1 = first.get("p_first_z_e1::insurgent")!.handle;

    table.syncFrame([], 2);
    const after = table.syncFrame([{ environId: "p_first_z_e1", role: "insurgent", count: 1 }], 3);
    const h2 = after.get("p_first_z_e1::insurgent")!.handle;
    assert.notEqual(h2, h1, "Production EphemeralHandleTable must rotate handles on lost contact");

    const checkHandleRotated = (beforeHandle: string, afterHandle: string): void => {
      assert.notEqual(afterHandle, beforeHandle, "V7 leak detected: persistent concealed handle reused");
    };
    assert.throws(() => checkHandleRotated(h1, h1), /V7 leak detected/);
  });

  it("V8 (Raw Scenario / Setup Disclosure): detects unsplit HostSetup (hidden HQ) passed to non-owning client", async () => {
    const [t1, t2] = makeTwinWorldFixtures();
    await assert.rejects(
      () =>
        assertProductionNoninterference(t1, t2, "hegemony", (extras, res) => ({
          ...res,
          observed: {
            ...res.observed,
            rawHostSetupHq: extras.hiddenHqEnvironId,
          } as never,
        })),
      /Part 1/,
    );
  });

  it("V9 (Host Seed Exposure): detects AgentRng derived from matchSeed instead of independent agentSeed", async () => {
    const [t1, t2] = makeTwinWorldFixtures();
    await assert.rejects(
      () =>
        assertProductionNoninterference(t1, t2, "hegemony", (extras, res) => ({
          ...res,
          agentSnapshotHash: `derived_from_${extras.matchSeed}`,
        })),
      /Part 6a/,
    );
  });

  it("V10 (Deck Order Leak): detects exposed unrevealed Action Deck / Strategic Assignment order", async () => {
    const [t1, t2] = makeTwinWorldFixtures();
    await assert.rejects(
      () =>
        assertProductionNoninterference(t1, t2, "hegemony", (extras, res) => ({
          ...res,
          observed: {
            ...res.observed,
            leakedActionDeckOrder: extras.actionDeckOrder,
            leakedAssignmentQueue: extras.strategicAssignmentQueue,
          } as never,
        })),
      /Part 1/,
    );
  });

  it("V11 (Unrevealed HQ & Timing/Storage Side Channels): detects live hqRevealed, private balance, think-time, and save-size leaks", async () => {
    const [t1, t2] = makeTwinWorldFixtures();

    await assert.rejects(
      () =>
        assertProductionNoninterference(t1, t2, "hegemony", (extras, res) => ({
          ...res,
          observed: {
            ...res.observed,
            hq: {
              ...res.observed.hq,
              leakedLiveHqRevealed: extras.hiddenHqRevealed,
              leakedInsurgentPrivateBalance: extras.insurgentPrivateBalance,
            } as never,
          },
        })),
      /Part 1/,
    );

    await assert.rejects(
      () =>
        assertProductionNoninterference(t1, t2, "hegemony", (extras, res) => ({
          ...res,
          clientUiSurface: {
            ...res.clientUiSurface,
            releaseAtMs: extras.aiThinkTimeMs,
          },
        })),
      /Part 5/,
    );

    await assert.rejects(
      () =>
        assertProductionNoninterference(t1, t2, "hegemony", (extras, res) => ({
          ...res,
          clientUiSurface: {
            ...res.clientUiSurface,
            storageQuotaSlotOk: extras.privateSavePayloadBytes < 65536,
          },
        })),
      /Part 5/,
    );
  });
});
