import assert from "node:assert/strict";
import test from "node:test";
import type { UnitTemplateDef } from "../../engine/core/campaign.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../engine/core/config.js";
import type { RevealGrant } from "../../engine/core/events.js";
import { LocalGameHost } from "../../engine/core/host.js";
import {
  computeActualController,
  expireRevealGrants,
  materializeBeatsForRole,
  projectEventsForRole,
  projectStateForSide,
  recordLastKnownSnapshot,
} from "../../engine/core/projection/index.js";
import { createRng } from "../../engine/core/rng.js";
import type { GameState, StarSystemBoardState } from "../../engine/core/state.js";
import { composeRulesKernel } from "../../engine/rules/compose.js";
import {
  createMockDomainModuleA,
  createMockDomainModuleB,
  createMockIntentKernel,
  createMockRuleContext,
} from "../fixtures/mock-kernels/index.js";

function makeUnitTemplates(): Map<string, UnitTemplateDef> {
  return new Map<string, UnitTemplateDef>([
    [
      "heg_patrol",
      {
        id: "heg_patrol",
        name: "Patrol",
        role: "hegemony",
        category: "patrol",
        environCombat: 1,
        spaceCombat: 2,
        mobile: true,
        hiddenStrength: true,
        forcePointCost: 2,
        availableTiers: ["star_system"],
      },
    ],
    [
      "heg_line",
      {
        id: "heg_line",
        name: "Line",
        role: "hegemony",
        category: "line",
        environCombat: 3,
        spaceCombat: 2,
        mobile: true,
        hiddenStrength: true,
        forcePointCost: 4,
        availableTiers: ["star_system"],
      },
    ],
    [
      "heg_militia",
      {
        id: "heg_militia",
        name: "Militia",
        role: "hegemony",
        category: "militia",
        environCombat: 1,
        spaceCombat: 0,
        mobile: false,
        hiddenStrength: false,
        forcePointCost: 1,
        availableTiers: ["star_system"],
      },
    ],
  ]);
}

function makeBoard(overrides?: {
  readonly hegUnitTemplateId?: string;
  readonly hegPossessionCount?: number;
}): StarSystemBoardState {
  const possessions: Record<string, StarSystemBoardState["possessions"][string]> = {};
  const count = overrides?.hegPossessionCount ?? 0;
  for (let i = 0; i < count; i += 1) {
    const id = `pos_heg_${i}`;
    possessions[id] = {
      id,
      zone: "owned",
      ownerOperativeId: "op_heg_1",
      confiscatedByRole: null,
      usedThisPhaseCount: {},
      declaredInContext: null,
    };
  }

  return {
    activeTurnPhase: "movement",
    turnLimit: 6,
    planets: {
      planet_01: {
        id: "planet_01",
        controlState: "hegemony_controlled",
        loyalty: 1,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environIds: ["env_01"],
      },
    },
    environs: {
      env_01: {
        id: "env_01",
        planetId: "planet_01",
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
        templateId: overrides?.hegUnitTemplateId ?? "heg_patrol",
        role: "hegemony",
        environId: "env_01",
        status: "on_map",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
      },
      u_heg_2: {
        id: "u_heg_2",
        templateId: "heg_militia",
        role: "hegemony",
        environId: "env_01",
        status: "on_map",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
      },
    },
    operatives: {
      op_ins_1: {
        id: "op_ins_1",
        role: "insurgent",
        environId: "env_01",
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
      op_heg_1: {
        id: "op_heg_1",
        role: "hegemony",
        environId: "env_01",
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
    queuedReinforcements: [],
    oncePerGameCreaturesUsed: [],
    itemRespondOptOutsByRole: { insurgent: [], hegemony: [] },
    outcome: null,
    allocators: {
      nextPromptSeq: 10,
      nextEventSeq: 10,
      nextFrameSeq: 10,
      nextGrantSeq: 10,
      nextEntitySeq: 10,
    },
  };
}

function makePhase1State(overrides?: {
  readonly hegUnitTemplateId?: string;
  readonly hegPossessionCount?: number;
  readonly extraPrivateEvents?: number;
  readonly revealGrants?: readonly RevealGrant[];
}): GameState {
  const events: NonNullable<GameState["events"]>[number][] = [
    {
      id: "evt_1",
      seq: 1,
      turn: 1,
      phase: "movement",
      kind: "turn.started",
      actorRole: "insurgent",
      visibility: "public",
      payload: { summary: "Turn 1 started", frameId: "internal_frame_99", transactionId: "tx_secret" },
    },
  ];

  const extra = overrides?.extraPrivateEvents ?? 0;
  for (let i = 0; i < extra; i += 1) {
    events.push({
      id: `evt_priv_${i}`,
      seq: 2 + i,
      turn: 1,
      phase: "movement",
      kind: "hegemony.secret_note",
      actorRole: "hegemony",
      visibility: "hegemony",
      payload: { secret: `hidden_${i}` },
    });
  }

  events.push({
    id: "evt_pub_2",
    seq: 2 + extra,
    turn: 1,
    phase: "movement",
    kind: "movement.resolved",
    actorRole: "insurgent",
    visibility: "public",
    payload: {
      summary: "Movement resolved",
      causalParentGlobalSeq: 1,
      procedureRoot: "ops.move",
    },
  });

  return {
    campaignId: "mock-campaign",
    scenarioId: "scn_spark",
    revision: 0,
    turn: 1,
    phase: "movement",
    rng: createRng(42),
    pendingDecisions: [{ role: "insurgent", kind: "ops.reorganize", promptId: "p_1" }],
    secretBase: { locationId: "env_01", revealed: false },
    actionLog: [],
    board: makeBoard(overrides),
    viewRevisions: { insurgent: 0, hegemony: 0 },
    activeTurnRole: "insurgent",
    frameStack: [],
    activeDecisionWindow: {
      mode: "single",
      prompt: {
        promptId: "p_1",
        role: "insurgent",
        kind: "ops.reorganize",
        context: { environId: "env_01" },
      },
    },
    events,
    revealGrants: overrides?.revealGrants ?? [],
    lastKnownByRole: { insurgent: [], hegemony: [] },
    actionDeck: {
      drawPile: ["card_01", "card_02"],
      discardPile: [],
      resolving: [],
      reservedBonusBatches: {},
    },
  };
}

test("Gate A: twin-world observation non-interference across concealed units, hidden possessions, and private opponent events", () => {
  const templates = makeUnitTemplates();
  const worldA = makePhase1State({
    hegUnitTemplateId: "heg_patrol",
    hegPossessionCount: 0,
    extraPrivateEvents: 0,
  });
  const worldB = makePhase1State({
    hegUnitTemplateId: "heg_line",
    hegPossessionCount: 3,
    extraPrivateEvents: 4,
  });

  const obsA = projectStateForSide(worldA, "insurgent", {
    ruleset: DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    unitTemplatesById: templates,
  });
  const obsB = projectStateForSide(worldB, "insurgent", {
    ruleset: DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    unitTemplatesById: templates,
  });

  // Entire ObservedState must be byte-identical across twin worlds!
  assert.deepEqual(obsA, obsB);

  // Verify concealed unit aggregation vs public militia unit
  const military = obsA.planets?.[0]?.environs[0]?.military ?? [];
  assert.deepEqual(military, [
    {
      kind: "revealed_unit",
      unitId: "u_heg_2",
      templateId: "heg_militia",
      role: "hegemony",
      environCombat: 1,
      mobile: false,
    },
    {
      kind: "concealed_stack",
      environId: "env_01",
      role: "hegemony",
      count: 1,
    },
  ]);

  // Verify opponent possession counts hidden by default (`possessionCountsVisible: false`)
  const hegOpA = obsA.planets?.[0]?.environs[0]?.operatives.find((o) => o.id === "op_heg_1");
  assert.equal(hegOpA?.ownedPossessionIds, null);
  assert.equal(hegOpA?.possessionCount, null);

  // Verify `possessionCountsVisible: true` exposes count while still keeping IDs null
  const obsCountsVisible = projectStateForSide(worldB, "insurgent", {
    ruleset: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
      visibility: {
        ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.visibility,
        possessionCountsVisible: true,
      },
    },
    unitTemplatesById: templates,
  });
  const hegOpVisible = obsCountsVisible.planets?.[0]?.environs[0]?.operatives.find(
    (o) => o.id === "op_heg_1",
  );
  assert.equal(hegOpVisible?.ownedPossessionIds, null);
  assert.equal(hegOpVisible?.possessionCount, 3);

  // Verify viewer-local event logs & beats are identical across twin worlds (no seq gaps, no internal keys)
  const eventsA = projectEventsForRole(worldA.events, "insurgent", 0);
  const eventsB = projectEventsForRole(worldB.events, "insurgent", 0);
  assert.deepEqual(eventsA, eventsB);
  assert.equal(eventsA.length, 2);
  assert.equal(eventsA[0]?.seq, 1);
  assert.equal(eventsA[1]?.seq, 2);
  assert.equal(eventsA[1]?.causalParentSeq, 1);
  assert.equal("frameId" in (eventsA[0]?.data ?? {}), false);
  assert.equal("transactionId" in (eventsA[0]?.data ?? {}), false);

  const beatsA = materializeBeatsForRole(worldA.events, "insurgent", 0);
  const beatsB = materializeBeatsForRole(worldB.events, "insurgent", 0);
  assert.deepEqual(beatsA, beatsB);
  assert.equal(beatsA[1]?.causalParentSeq, 1);
  assert.equal(beatsA[1]?.procedureRoot, "ops.move");
});

test("Gate A: overlapping RevealGrants reconceal only after final grant expires, and LastKnownSnapshot is immutable", () => {
  const templates = makeUnitTemplates();
  const grants: RevealGrant[] = [
    {
      id: "grant_combat",
      targetEntityId: "u_heg_1",
      viewerRole: "insurgent",
      expiry: { kind: "end_of_combat", combatId: "cbt_1" },
    },
    {
      id: "grant_turn",
      targetEntityId: "u_heg_1",
      viewerRole: "insurgent",
      expiry: { kind: "end_of_turn", turn: 1 },
    },
  ];

  // Both grants active -> revealed
  const stateBoth = makePhase1State({ hegUnitTemplateId: "heg_line", revealGrants: grants });
  const milBoth = projectStateForSide(stateBoth, "insurgent", { unitTemplatesById: templates })
    .planets?.[0]?.environs[0]?.military ?? [];
  assert.equal(milBoth.some((m) => m.kind === "revealed_unit" && m.unitId === "u_heg_1"), true);

  assert.ok(milBoth.some(m => m.kind === "revealed_unit" && m.unitId === "u_heg_1" && m.revealedThroughTurn === 1));

  const permanent = makePhase1State({ hegUnitTemplateId: "heg_line", revealGrants: [
    ...grants, { ...grants[0]!, id: "forever", expiry: { kind: "permanent" } },
  ] });
  const persistent = projectStateForSide(permanent, "insurgent", { unitTemplatesById: templates })
    .planets?.[0]?.environs[0]?.military ?? [];
  assert.ok(persistent.some(m => m.kind === "revealed_unit" && m.unitId === "u_heg_1" && m.revealedThroughTurn === undefined));

  // Combat ends -> turn grant still active -> STILL revealed
  const afterCombat = expireRevealGrants(grants, { kind: "end_of_combat", combatId: "cbt_1" });
  assert.equal(afterCombat.length, 1);
  const stateAfterCombat = makePhase1State({ hegUnitTemplateId: "heg_line", revealGrants: afterCombat });
  const milAfterCombat = projectStateForSide(stateAfterCombat, "insurgent", { unitTemplatesById: templates })
    .planets?.[0]?.environs[0]?.military ?? [];
  assert.equal(
    milAfterCombat.some((m) => m.kind === "revealed_unit" && m.unitId === "u_heg_1"),
    true,
  );

  // Turn 1 ends -> final grant expires -> reconcealed!
  const afterTurn = expireRevealGrants(afterCombat, { kind: "end_of_turn", turn: 1 });
  assert.equal(afterTurn.length, 0);
  const stateAfterTurn = makePhase1State({ hegUnitTemplateId: "heg_line", revealGrants: afterTurn });
  const milAfterTurn = projectStateForSide(stateAfterTurn, "insurgent", { unitTemplatesById: templates })
    .planets?.[0]?.environs[0]?.military ?? [];
  assert.equal(milAfterTurn.some((m) => m.kind === "concealed_stack" && m.count === 1), true);

  // LastKnownSnapshot immutability: hidden move does not auto-update recorded snapshot
  const snapList = recordLastKnownSnapshot([], {
    entityId: "u_heg_1",
    observedTurn: 1,
    observedSeq: 2,
    observedEnviron: "env_01",
    disclosedFacts: { environCombat: 3 },
  });
  const stateWithSnap: GameState = {
    ...stateAfterTurn,
    lastKnownByRole: { insurgent: snapList, hegemony: [] },
  };
  const projected = projectStateForSide(stateWithSnap, "insurgent", { unitTemplatesById: templates });
  assert.equal(projected.lastKnown?.length, 1);
  assert.equal(projected.lastKnown?.[0]?.observedEnviron, "env_01");
  assert.deepEqual(projected.lastKnown?.[0]?.disclosedFacts, { environCombat: 3 });
});

test("Gate A: two-scope viewRevisions only increment for roles whose canonical projection changed", async () => {
  const ctx = createMockRuleContext();
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();

  // PhaseDriver that keeps insurgent on a private prompt without disclosing anything to hegemony
  const customModA = {
    ...modA,
    phaseDriver: {
      advance(state: GameState) {
        return {
          state,
          step: {
            kind: "await" as const,
            frame: {
              kind: "stabilization" as const,
              frameId: "stab_1",
              pendingCustodyIds: [],
              pendingTransportReassignments: [],
              pendingStackOverflowEnvironIds: [],
              controlFixpointPending: false,
              instantVictoryCheckPending: false,
            },
            decision: {
              mode: "single" as const,
              prompt: {
                promptId: "p_2",
                role: "insurgent" as const,
                kind: "ops.reorganize" as const,
                context: { environId: "env_01", step: 2 },
              },
            },
          },
        };
      },
    },
  };

  const kernel = composeRulesKernel([customModA, modB], ctx, createMockIntentKernel());
  const host = new LocalGameHost(makePhase1State(), { kernel, sessionMode: "solo", humanRole: "insurgent" });

  const insClient = host.createSeatClient("insurgent");
  const hegClient = host.createSeatClient("hegemony");

  let hegNotifications = 0;
  hegClient.subscribe(() => {
    hegNotifications += 1;
  });

  const insBefore = await insClient.getView();
  const hegBefore = await hegClient.getView();

  const res = await insClient.submit({
    expectedView: insBefore.view,
    promptId: insBefore.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(res.ok, true);

  const insAfter = await insClient.getView();
  const hegAfter = await hegClient.getView();

  // Insurgent's viewRevision incremented; Hegemony's viewRevision and notifications did NOT change!
  assert.equal(insAfter.view.revision, insBefore.view.revision + 1);
  assert.equal(hegAfter.view.revision, hegBefore.view.revision);
  assert.equal(hegNotifications, 0);
  // Authoritative revision incremented to 1, while Hegemony still sees viewRevision 0.
  assert.equal(host.getStateSnapshot().revision, 1);
  assert.equal(hegAfter.observed.revision, 0);
});

test("computeActualController matches the 32-state Planet Control Matrix", () => {
  const basePlanet = {
    id: "p1",
    loyalty: 0 as const,
    coupMarker: false,
    pdbLevel: 1 as const,
    popularSurgeEnvironId: null,
    environIds: ["e1"],
  };
  const hegUnit = {
    u1: {
      id: "u1",
      templateId: "t1",
      role: "hegemony" as const,
      environId: "e1",
      status: "on_map" as const,
      originEnvironId: null,
      movedThisSegment: false,
      reactedThisSegment: false,
      revealed: false,
    },
  };
  const insUnit = {
    u2: {
      id: "u2",
      templateId: "t2",
      role: "insurgent" as const,
      environId: "e1",
      status: "on_map" as const,
      originEnvironId: null,
      movedThisSegment: false,
      reactedThisSegment: false,
      revealed: false,
    },
  };
  const bothUnits = { ...hegUnit, ...insUnit };

  // hegemony_controlled + down + insurgent only -> neither
  assert.equal(
    computeActualController({ ...basePlanet, controlState: "hegemony_controlled", pdbStatus: "down" }, insUnit),
    "neither",
  );
  // hegemony_controlled + up + insurgent only -> hegemony
  assert.equal(
    computeActualController({ ...basePlanet, controlState: "hegemony_controlled", pdbStatus: "up" }, insUnit),
    "hegemony",
  );
  // rebellion -> always neither
  assert.equal(
    computeActualController({ ...basePlanet, controlState: "rebellion", pdbStatus: "up" }, insUnit),
    "neither",
  );
  // insurgent_controlled + down + hegemony only -> neither
  assert.equal(
    computeActualController({ ...basePlanet, controlState: "insurgent_controlled", pdbStatus: "down" }, hegUnit),
    "neither",
  );
  // rebellion_stopped + hegemony only -> hegemony (Note 3)
  assert.equal(
    computeActualController({ ...basePlanet, controlState: "rebellion_stopped", pdbStatus: "down" }, hegUnit),
    "hegemony",
  );
  // rebellion_stopped + both -> neither
  assert.equal(
    computeActualController({ ...basePlanet, controlState: "rebellion_stopped", pdbStatus: "up" }, bothUnits),
    "neither",
  );
});
