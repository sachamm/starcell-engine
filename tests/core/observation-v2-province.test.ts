import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createObservationDeltaEvent,
  foldObservations,
  FORBIDDEN_V2_OBSERVATION_KEYS,
  type ObservationEvent,
  type ObservationPatchV2,
  type ObservedDriftStackV2,
  type ObservedHqViewV2,
  type ObservedOrbitBoxV2,
  type ObservedPlanetV2,
  type ObservedProvinceEconomyV2,
  type ObservedSovereignV2,
  type ObservedStateV2,
  type ObservedTransit,
  type ObservedWithheldUnit,
  type PostMatchDisclosurePayload,
  type ProvinceRoleView,
  type PublicCatalog,
  type RetainedPlaybackWindow,
  type RoleView,
  type SeatClient,
  type WireDecisionRequest,
} from "../../engine/core/index.js";

function makePlanet(
  id: string,
  overrides: Partial<ObservedPlanetV2> = {},
): ObservedPlanetV2 {
  return {
    id,
    controlState: "hegemony_controlled",
    actualController: "hegemony",
    loyalty: 1,
    coupMarker: false,
    pdbLevel: 1,
    pdbStatus: "up",
    popularSurgeEnvironId: null,
    environs: [
      {
        id: `${id}_env_01`,
        planetId: id,
        military: [],
        operatives: [],
        missionGroups: [],
        hasInsurgentCamp: false,
        reactionStatus: "not_eligible",
      },
    ],
    ...overrides,
  };
}

function makeProvinceBaseState(
  overrides: Partial<ObservedStateV2> = {},
): ObservedStateV2 {
  return {
    viewerRole: "insurgent",
    campaignId: "camp_synth_01",
    scenarioId: "scen_province_01",
    tier: "province",
    obsSeq: 1,
    turn: 1,
    phase: "movement",
    activeTurnRole: "insurgent",
    turnLimit: 12,
    turnSlot: 1,
    playerTurnOrdinal: 1,
    intelObjective: { insurgent: false, hegemony: false },
    planets: [
      makePlanet("zzz_planet_01"),
      makePlanet("mmm_planet_02"),
      makePlanet("aaa_planet_03"),
    ],
    deckSummary: {
      drawPileCount: 24,
      discardPileCount: 6,
      resolvingCount: 0,
      reservedBonusCount: 0,
    },
    waitingOn: [],
    hasActiveDecision: true,
    activeDecisionKind: "space.move",
    activeDecisionOrdinal: 1,
    hq: {
      mode: "relocatable_extension",
      role: "insurgent",
      locationEnvironId: "zzz_planet_01_env_01",
      locationPlanetId: "zzz_planet_01",
      hqRevealed: false,
      destroyed: false,
      inTransitDestinationPlanetId: null,
      inTransit: null,
      cooldownRemainingPlayerTurns: 0,
      privateBalance: 5,
      immutableFacts: [],
      excludedPlanetIds: [],
      nextFactSeq: 1,
    },
    terminalOutcome: null,
    withheldUnits: [],
    ownerUnplacedOrOffMapFixedCounts: {},
    ownerUnplacedFixedAffinities: {},
    ...overrides,
  };
}

describe("ObservationV2 Province contracts: planetDeltas, resync_snapshot & explicit resets", () => {
  it("merges keyed planetDeltas partially while preserving canonical catalog order", () => {
    const base = makeProvinceBaseState();

    const updatedThird = makePlanet("aaa_planet_03", {
      controlState: "rebellion",
      actualController: "neither",
      loyalty: -2,
      coupMarker: true,
    });
    const updatedFirst = makePlanet("zzz_planet_01", {
      pdbLevel: 2,
      pdbStatus: "down",
    });

    // Supply planetDeltas in reversed order relative to base.planets
    const patch: ObservationPatchV2 = {
      planetDeltas: [updatedThird, updatedFirst],
    };
    const deltaEvt: ObservationEvent = {
      seq: 2,
      turn: 1,
      phase: "movement",
      kind: "observation.delta",
      body: { patch },
    };

    const folded = foldObservations(base, [deltaEvt]);
    assert.equal(folded.obsSeq, 2);
    assert.deepEqual(
      folded.planets.map((p) => p.id),
      ["zzz_planet_01", "mmm_planet_02", "aaa_planet_03"],
    );
    assert.equal(folded.planets[0]!.pdbLevel, 2);
    assert.equal(folded.planets[0]!.pdbStatus, "down");
    // Untouched middle planet stays identical
    assert.deepEqual(folded.planets[1], base.planets[1]);
    assert.equal(folded.planets[2]!.controlState, "rebellion");
    assert.equal(folded.planets[2]!.coupMarker, true);
  });

  it("createObservationDeltaEvent emits keyed planetDeltas for partial planet updates and round-trips cleanly", () => {
    const base = makeProvinceBaseState();
    const next: ObservedStateV2 = {
      ...base,
      obsSeq: 2,
      planets: [
        base.planets[0]!,
        makePlanet("mmm_planet_02", { loyalty: -1, pdbStatus: "down" }),
        base.planets[2]!,
      ],
    };

    const deltaEvt = createObservationDeltaEvent(base, next, 2);
    const patch = deltaEvt.body["patch"] as ObservationPatchV2;
    assert.equal(patch.planets, undefined);
    assert.ok(Array.isArray(patch.planetDeltas));
    assert.equal(patch.planetDeltas.length, 1);
    assert.equal(patch.planetDeltas[0]!.id, "mmm_planet_02");

    const folded = foldObservations(base, [deltaEvt]);
    assert.deepEqual(folded, next);
  });

  it("rejects duplicate delta.id in planetDeltas with RangeError", () => {
    const base = makeProvinceBaseState();
    const dupEvent: ObservationEvent = {
      seq: 2,
      turn: 1,
      phase: "movement",
      kind: "observation.delta",
      body: {
        patch: {
          planetDeltas: [
            makePlanet("mmm_planet_02", { loyalty: 0 }),
            makePlanet("mmm_planet_02", { loyalty: -1 }),
          ],
        } satisfies ObservationPatchV2,
      },
    };

    assert.throws(
      () => foldObservations(base, [dupEvent]),
      (err: unknown) => err instanceof RangeError && /Duplicate planetDelta id/i.test(err.message),
    );
  });

  it("rejects unknown delta.id in planetDeltas with RangeError", () => {
    const base = makeProvinceBaseState();
    const unknownEvent: ObservationEvent = {
      seq: 2,
      turn: 1,
      phase: "movement",
      kind: "observation.delta",
      body: {
        patch: {
          planetDeltas: [makePlanet("planet_does_not_exist")],
        } satisfies ObservationPatchV2,
      },
    };

    assert.throws(
      () => foldObservations(base, [unknownEvent]),
      (err: unknown) => err instanceof RangeError && /Unknown planetDelta id/i.test(err.message),
    );
  });

  it("preserves legacy full-array patch.planets replacement compatibility", () => {
    const base = makeProvinceBaseState();
    const replacementPlanets = [
      makePlanet("planet_new_01", { loyalty: 2 }),
      makePlanet("planet_new_02", { loyalty: -2 }),
    ];
    const legacyEvent: ObservationEvent = {
      seq: 2,
      turn: 1,
      phase: "movement",
      kind: "observation.delta",
      body: {
        patch: {
          planets: replacementPlanets,
        } satisfies ObservationPatchV2,
      },
    };

    const folded = foldObservations(base, [legacyEvent]);
    assert.deepEqual(folded.planets, replacementPlanets);
  });

  it("handles resync_snapshot atomic replacement and rejects any FORBIDDEN_V2_OBSERVATION_KEYS", () => {
    const base = makeProvinceBaseState({
      obsSeq: 1,
      searchContinuation: {
        searchScopeId: "vh_t_1",
        searchingRole: "hegemony",
        targetEnvironId: "zzz_planet_01_env_01",
        targetGroupId: "vh_g_1",
        remainingSearchTypes: ["military"],
        chosenOrder: ["military"],
        returnStage: "run_search",
      },
    });

    const replacement = makeProvinceBaseState({
      obsSeq: 40,
      turn: 4,
      phase: "missions",
      replayFloorObsSeq: 40,
      searchContinuation: null,
      planets: [makePlanet("zzz_planet_01", { loyalty: -1 })],
    });

    const resyncEvt: ObservationEvent = {
      seq: 40,
      turn: 4,
      phase: "missions",
      kind: "resync_snapshot",
      body: { snapshot: replacement },
    };

    const folded = foldObservations(base, [resyncEvt]);
    assert.deepEqual(folded, replacement);
    assert.equal(folded.searchContinuation, null);
    assert.equal(folded.replayFloorObsSeq, 40);

    // Reject missing/null snapshot
    assert.throws(
      () =>
        foldObservations(base, [
          {
            seq: 41,
            turn: 4,
            phase: "missions",
            kind: "resync_snapshot",
            body: {},
          },
        ]),
      RangeError,
    );

    // Reject EVERY key in FORBIDDEN_V2_OBSERVATION_KEYS (top-level and nested)
    for (const forbiddenKey of FORBIDDEN_V2_OBSERVATION_KEYS) {
      const topLevelBad: ObservationEvent = {
        seq: 41,
        turn: 4,
        phase: "missions",
        kind: "resync_snapshot",
        body: {
          snapshot: {
            ...replacement,
            [forbiddenKey]: "leaked_value",
          },
        },
      };
      assert.throws(
        () => foldObservations(base, [topLevelBad]),
        (err: unknown) => err instanceof RangeError && err.message.includes(forbiddenKey),
        `Expected top-level forbidden key "${forbiddenKey}" to throw RangeError`,
      );

      const nestedBad: ObservationEvent = {
        seq: 41,
        turn: 4,
        phase: "missions",
        kind: "resync_snapshot",
        body: {
          snapshot: {
            ...replacement,
            planets: [
              {
                ...replacement.planets[0]!,
                environs: [
                  {
                    ...replacement.planets[0]!.environs[0]!,
                    [forbiddenKey]: 999,
                  },
                ],
              },
            ],
          },
        },
      };
      assert.throws(
        () => foldObservations(base, [nestedBad]),
        (err: unknown) => err instanceof RangeError && err.message.includes(forbiddenKey),
        `Expected nested forbidden key "${forbiddenKey}" to throw RangeError`,
      );
    }
  });

  it("handles explicit null / [] / {} clearing across Province continuations, withheldUnits, transit, hq, and owner-unplaced maps", () => {
    const withheld: readonly ObservedWithheldUnit[] = [
      {
        unitId: "vh_u_1",
        templateId: "tpl_garrison_01",
        role: "insurgent",
        originEnvironId: "zzz_planet_01_env_01",
        environAffinity: "urban",
        creationRank: 0,
      },
    ];

    const transit: ObservedTransit = {
      planetId: "zzz_planet_01",
      destinationEnvironId: "zzz_planet_01_env_01",
      cohortCount: 2,
      moverRole: "insurgent",
      parentContinuationKind: "hyperjump",
      origin: { kind: "orbit", planetId: "mmm_planet_02" },
      destination: { kind: "orbit", planetId: "zzz_planet_01" },
      units: [
        {
          id: "vh_u_2",
          templateId: "tpl_cruiser_01",
          environAffinity: "urban",
          loadedGroundUnitIds: ["vh_u_3"],
        },
      ],
      cargoGroups: [{ carrierHandle: "vh_c_1", cargoUnitIds: ["vh_u_3"] }],
      hasEscorts: true,
    };

    const populated = makeProvinceBaseState({
      withheldUnits: withheld,
      transit,
      searchContinuation: {
        searchScopeId: "vh_t_2",
        searchingRole: "hegemony",
        targetEnvironId: "zzz_planet_01_env_01",
        targetGroupId: "vh_g_1",
        remainingSearchTypes: ["military", "operative"],
        chosenOrder: ["military"],
        returnStage: "run_search",
        isHqSweep: false,
      },
      missionSelectionContinuation: {
        planetId: "zzz_planet_01",
        environId: "zzz_planet_01_env_01",
        missionDefId: "mis_subvert",
        groupId: "vh_g_1",
        targetKind: "domino_targets",
        eligibleTargetIds: ["aaa_planet_03"],
        remainingDominoCount: 1,
      },
      operativeCombatContinuation: {
        combatScopeId: "vh_t_3",
        source: "creature",
        environId: "zzz_planet_01_env_01",
        attackerRole: null,
        defenderRole: "insurgent",
        round: 2,
        weaponMode: "firefight",
        objective: "kill",
        creatureId: "cr_01",
        creatureWounds: 1,
        activeDefenderIds: ["op_01"],
        inactiveDefenderIds: [],
        returnStage: "posture",
      },
      missionDraw: {
        environId: "zzz_planet_01_env_01",
        drawCount: 2,
        drawLimit: 3,
        bonusPhaseActive: true,
        activeBonusGroupId: "vh_g_1",
        remainingBonusGroupIds: ["vh_g_2"],
      },
      ownerUnplacedOrOffMapFixedCounts: { tpl_garrison_01: 2 },
      ownerUnplacedFixedAffinities: { tpl_garrison_01: { urban: 2 } },
    });

    const clearedPatch: ObservationPatchV2 = {
      searchContinuation: null,
      missionSelectionContinuation: null,
      operativeCombatContinuation: null,
      transit: null,
      missionDraw: null,
      hq: null,
      withheldUnits: [],
      ownerUnplacedOrOffMapFixedCounts: {},
      ownerUnplacedFixedAffinities: {},
    };

    const folded = foldObservations(populated, [
      {
        seq: 2,
        turn: 1,
        phase: "missions",
        kind: "observation.delta",
        body: { patch: clearedPatch },
      },
    ]);

    assert.equal(folded.searchContinuation, null);
    assert.equal(folded.missionSelectionContinuation, null);
    assert.equal(folded.operativeCombatContinuation, null);
    assert.equal(folded.transit, null);
    assert.equal(folded.missionDraw, null);
    assert.deepEqual(folded.hq, { mode: "disabled" });
    assert.deepEqual(folded.withheldUnits, []);
    assert.deepEqual(folded.ownerUnplacedOrOffMapFixedCounts, {});
    assert.deepEqual(folded.ownerUnplacedFixedAffinities, {});

    // Verify delta generation + fold round-trip preserves explicit resets too
    const nextWithCleared: ObservedStateV2 = {
      ...populated,
      obsSeq: 3,
      searchContinuation: null,
      missionSelectionContinuation: null,
      operativeCombatContinuation: null,
      transit: null,
      missionDraw: null,
      withheldUnits: [],
      ownerUnplacedOrOffMapFixedCounts: {},
      ownerUnplacedFixedAffinities: {},
    };
    const roundTripDelta = createObservationDeltaEvent(populated, nextWithCleared, 3);
    assert.deepEqual(foldObservations(populated, [roundTripDelta]), nextWithCleared);
  });

  it("supports full Province V2 types across observation, client, session, and catalog contracts", () => {
    const orbitBox: ObservedOrbitBoxV2 = {
      planetId: "zzz_planet_01",
      military: [
        {
          kind: "concealed_stack",
          handle: "vh_s_1",
          firstObservedSeq: 1,
          environId: "zzz_planet_01_env_01",
          role: "hegemony",
          count: 3,
          hasAttachedMilitaryUnits: true,
          cargoGroups: [{ carrierHandle: "vh_c_1", cargoUnitIds: ["vh_u_9"] }],
        },
      ],
      operatives: [],
      transports: [],
      missionGroups: [],
      interceptionStack: {
        role: "hegemony",
        stackHandle: "vh_s_2",
        unitCount: 2,
        battleResolved: false,
      },
    };

    const driftStack: ObservedDriftStackV2 = {
      id: "vh_d_1",
      systemId: "sys_01",
      role: "insurgent",
      driftState: "minor_drift",
      enteredPlayerTurnOrdinal: 2,
      military: [],
      operatives: [],
      transports: [],
    };

    const sovereign: ObservedSovereignV2 = {
      sovereignId: "sov_01",
      provinceId: "prov_01",
      homePlanetId: "zzz_planet_01",
      homeEnvironId: "zzz_planet_01_env_01",
      activeRole: "insurgent",
      activated: true,
      capturedOrRemoved: false,
      assassinated: false,
      wounds: 0,
    };

    const economy: ObservedProvinceEconomyV2 = {
      forcePointsByRole: { insurgent: 6, hegemony: 8 },
      poolRemainingByTemplate: { tpl_garrison_01: 4 },
      purchasedCaps: { hegemony: { elite: 1 } },
      pdbUpgradesThisTurn: { zzz_planet_01: 1 },
      pendingOffMapReinforcements: [],
    };

    const hegHq: ObservedHqViewV2 = {
      mode: "relocatable_extension",
      role: "hegemony",
      hqExists: true,
      destroyed: false,
      excludedPlanetIds: ["aaa_planet_03"],
      immutableFacts: [
        {
          id: "hq_fact_1",
          kind: "planet_excluded",
          turn: 1,
          playerTurnOrdinal: 1,
          planetId: "aaa_planet_03",
          text: "Planet excluded.",
        },
      ],
      nextFactSeq: 2,
    };

    const state = makeProvinceBaseState({
      orbits: { zzz_planet_01: orbitBox },
      driftStacks: [driftStack],
      sovereigns: [sovereign],
      economy,
      hq: hegHq,
      retiredSubstituteCountByRole: { insurgent: 1, hegemony: 0 },
      publicEliminatedUnitCountsByTemplate: { insurgent: { tpl_garrison_01: 1 }, hegemony: {} },
      publicScheduledReinforcementsDeliveredByTemplate: { insurgent: {}, hegemony: {} },
      publicEliminatedUnitCountsByAffinity: { insurgent: { tpl_garrison_01: { urban: 1 } }, hegemony: {} },
      publicScheduledReinforcementsDeliveredByAffinity: { insurgent: {}, hegemony: {} },
      disclosedPossessionsByRole: { insurgent: [], hegemony: [] },
      inoperativePossessionIds: ["pos_01"],
      oncePerGameCreaturesUsed: ["cr_01"],
      archivedHqFacts: [],
      replayFloorObsSeq: 0,
    });

    // Type-check client, session, and catalog contracts
    const window: RetainedPlaybackWindow = {
      replayFloorObsSeq: 0,
      replayFloorTurn: 1,
      latestObsSeq: state.obsSeq,
      baseObservation: state,
      v2Deltas: [],
      timelineCursorMap: [{ domainEventSeq: 1, obsSeq: 1 }],
    };
    assert.equal(window.latestObsSeq, 1);

    const req: WireDecisionRequest = {
      promptOrdinal: 1,
      decisionToken: "tok_opaque_1",
      kind: "space.move",
      deadlinePhase: "movement",
      context: {},
      draftResumeKey: "draft_k_1",
    };
    assert.equal(req.draftResumeKey, "draft_k_1");

    const disclosure: PostMatchDisclosurePayload = {
      authorized: true,
      outcome: {
        winner: "insurgent",
        reason: "concession",
        turn: 3,
        insurgentVp: 5,
        vpThreshold: 5,
      },
      secretBaseLocationId: "zzz_planet_01_env_01",
      secretBaseRevealed: false,
      totalAuthoritativeActions: 12,
      provinceDisclosure: {
        hqHistory: hegHq.immutableFacts,
        aiBeliefDiagnostics: { entropy: 0.42 },
      },
    };
    assert.equal(disclosure.provinceDisclosure?.hqHistory.length, 1);

    // Structural compile-time check for ProvinceRoleView, RoleView.replayFloor, SeatClient optional methods, and PublicCatalog Province fields
    const catalogPartial: Partial<PublicCatalog> = {
      entrySystems: [{ systemId: "sys_01", routes: [] }],
      sovereigns: [],
      royalHomePlanetIds: ["zzz_planet_01"],
      expandedDiceRows: [],
      substituteTemplates: [],
      substituteCapsByRole: {
        insurgent: { maxTotalOperatives: 10, maxConcurrentSubstitutes: 5 },
        hegemony: { maxTotalOperatives: 10, maxConcurrentSubstitutes: 3 },
      },
      populationHomeworlds: { pop_01: ["zzz_planet_01"] },
      provinceSetup: {
        recurringFpSchedule: { mode: "controlled_planet_fp_sum" },
        insurgentZeroControlledStartPolicy: "off_map_entry_turn1",
        insurgentStartsOffMap: true,
      },
      specialPurchaseCapsByRole: {
        insurgent: { elite: 1 },
        hegemony: { elite: 2, specialist_ambush: 1 },
      },
      startingForceCountsByRole: { insurgent: { tpl_garrison_01: 2 }, hegemony: {} },
      startingForceAffinitiesByRole: {
        insurgent: { tpl_garrison_01: { urban: 2 } },
        hegemony: {},
      },
      scheduledReinforcements: [],
    };
    assert.equal(catalogPartial.provinceSetup?.insurgentStartsOffMap, true);

    const roleViewCheck: Pick<RoleView<"insurgent">, "replayFloor"> = {
      replayFloor: { obsSeq: 0, turn: 1 },
    };
    const provViewCheck: Pick<ProvinceRoleView<"insurgent">, "observedV2" | "replayFloor"> = {
      observedV2: state,
      ...(roleViewCheck.replayFloor !== undefined
        ? { replayFloor: roleViewCheck.replayFloor }
        : {}),
    };
    const seatClientOptionalCheck: Pick<
      SeatClient<"insurgent">,
      "rewindPhase" | "getRetainedPlaybackWindow"
    > = {};
    assert.equal(provViewCheck.observedV2.tier, "province");
    assert.equal(seatClientOptionalCheck.rewindPhase, undefined);
  });
});
