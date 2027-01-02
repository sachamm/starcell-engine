import assert from "node:assert/strict";
import test from "node:test";
import {
  AggressiveRandomAgentV2,
  buildProvinceCatalogIndex,
  compareProvinceHqTuple,
  ConcealedStackBeliefTracker,
  createCandidateLegalActionSpace,
  createDecisionContext,
  createObserveContext,
  createWorkerAiRuntime,
  decodeCurrentTurnTreasuryTable,
  decodeProvinceHqPosteriorTable,
  DEFAULT_WORK_BUDGETS,
  deriveDecisionRng,
  encodeCurrentTurnTreasuryTable,
  encodeProvinceHqPosteriorTable,
  foldAgentHistory,
  handleAiWorkerMessage,
  packCooldownHorizonBucket,
  packDepartureProfileKey,
  packProvinceHqFlags,
  PROVINCE_HQ_BELIEF_CONTINUATION_BUDGET_BYTES,
  PROVINCE_HQ_BELIEF_MAX_CONTINUATION_BYTES,
  PROVINCE_HQ_BELIEF_MAX_ENTRIES,
  PROVINCE_HQ_BELIEF_MAX_POSTERIOR_BYTES,
  PROVINCE_HQ_BELIEF_MAX_TREASURY_BYTES,
  PROVINCE_HQ_BELIEF_WEIGHT_SUM,
  PROVINCE_HQ_COOLDOWN_BUCKET_CAP,
  PROVINCE_HQ_NULL_ORDINAL,
  ProvinceBeliefTracker,
  recoverZeroSupportHypotheses,
  truncateAndRenormalizePosterior,
  UniformRandomAgentV2,
  unpackDepartureProfileKey,
  unpackProvinceHqFlags,
  type DecisionRecord,
  type ProvinceHqHypothesisTuple,
  type ProvinceHqPosteriorEntry,
} from "../../engine/ai/index.js";
import type { ActionPayload } from "../../engine/core/actions.js";
import type { PublicCatalog } from "../../engine/core/catalog.js";
import type { ObservedState } from "../../engine/core/client.js";
import type { ObservationEvent, ObservedStateV2 } from "../../engine/core/observation.js";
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
        size: 3,
        hidingCapacity: 2,
        searchModifier: 0,
        isHqEligible: true,
      });
    }
    planets.push({
      id: planetId,
      name: `Planet ${p}`,
      planetClass: "standard",
      initialLoyalty: 0,
      initialControl: "neutral",
      initialPdbLevel: 0,
      environs,
    });
  }

  return {
    manifest: {
      id: "camp_synthetic_province",
      name: "Synthetic Province",
      version: "0.2.0",
      schemaVersion: "0.2.0",
    },
    scenarioId: "scn_synthetic_province",
    scenarioName: "Synthetic Province",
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
        unitPoolLimits: { u_ins_patrol: 4 },
        provinceUnitPoolLimits: { u_ins_patrol: 4 },
      },
      {
        id: "fac_heg",
        role: "hegemony",
        name: "Hegemony",
        unitPoolLimits: {
          u_heg_line: 6,
          u_heg_zero_in_province: 4,
          u_heg_galactic_only: 5,
        },
        provinceUnitPoolLimits: {
          u_heg_line: 6,
          u_heg_zero_in_province: 0,
        },
      },
    ],
    characters: [],
    units: [
      {
        id: "u_heg_line",
        name: "Line",
        role: "hegemony",
        category: "hegemony_mobile",
        environCombat: 3,
        spaceCombat: 2,
        mobile: true,
        hiddenStrength: true,
        availableTiers: ["star_system", "province", "galactic"],
        provinceOverrides: { environCombat: 4 },
      },
      {
        id: "u_heg_zero_in_province",
        name: "Zeroed In Province",
        role: "hegemony",
        category: "hegemony_mobile",
        environCombat: 8,
        spaceCombat: 2,
        mobile: true,
        hiddenStrength: true,
        availableTiers: ["star_system", "province"],
      },
      {
        id: "u_heg_omitted_limit",
        name: "Omitted Limit",
        role: "hegemony",
        category: "hegemony_mobile",
        environCombat: 2,
        spaceCombat: 1,
        mobile: true,
        hiddenStrength: true,
        availableTiers: ["province"],
      },
      {
        id: "u_heg_galactic_only",
        name: "Galactic Only",
        role: "hegemony",
        category: "hegemony_mobile",
        environCombat: 9,
        spaceCombat: 5,
        mobile: true,
        hiddenStrength: true,
        availableTiers: ["galactic"],
      },
    ],
    missions: [],
    possessions: [],
    transports: [
      {
        id: "tr_courier_0",
        name: "Courier 0",
        role: "insurgent",
        maneuver: 4,
        passengers: 2,
      },
      {
        id: "tr_courier_1",
        name: "Courier 1",
        role: "insurgent",
        maneuver: 3,
        passengers: 2,
      },
    ],
    actionCards: [],
  } as unknown as PublicCatalog;
}

function makeObservedV2(
  catalog: PublicCatalog,
  overrides?: Partial<ObservedStateV2>,
): ObservedStateV2 {
  const planets = catalog.systems.flatMap((s) =>
    s.planets.map((p) => ({
      id: p.id,
      controlState: "neutral",
      actualController: "neutral",
      loyalty: 0,
      coupMarker: false,
      pdbLevel: 0,
      pdbStatus: "down",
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

  return {
    schemaVersion: 2,
    viewerRole: "hegemony",
    campaignId: catalog.manifest.id,
    scenarioId: catalog.scenarioId,
    obsSeq: 0,
    turn: 1,
    turnLimit: catalog.turnLimit,
    activeTurnRole: "hegemony",
    phase: "search",
    intelObjective: { insurgent: false, hegemony: false },
    planets,
    deckSummary: null,
    waitingOn: [],
    hq: {
      mode: "relocatable_extension",
      role: "hegemony",
      hqExists: true,
      destroyed: false,
      excludedPlanetIds: [],
      immutableFacts: [],
      nextFactSeq: 1,
    },
    terminalOutcome: null,
    ...overrides,
  } as unknown as ObservedStateV2;
}

test("belief.ts filters Province concealed-stack prior by availableTiers and resolveEffectiveProvincePoolLimit", () => {
  const catalog = makeSyntheticProvinceCatalog(1, 1);
  const tracker = new ConcealedStackBeliefTracker("insurgent");

  const observed: ObservedState = {
    viewerRole: "insurgent",
    campaignId: catalog.manifest.id,
    scenarioId: catalog.scenarioId,
    revision: 1,
    viewRevision: 1,
    turn: 1,
    phase: "search",
    pendingDecisions: [],
    knownSecretBaseLocationId: null,
    secretBaseRevealed: false,
    actionCount: 1,
    turnContext: {
      turn: 1,
      turnLimit: 12,
      activeTurnRole: "insurgent",
      phase: "search",
      intelObjective: { insurgent: false, hegemony: false },
    },
    planets: [
      {
        id: "planet_0",
        controlState: "hegemony_controlled",
        actualController: "neither",
        loyalty: 0,
        coupMarker: false,
        pdbLevel: 0,
        pdbStatus: "down",
        popularSurgeEnvironId: null,
        environs: [
          {
            id: "env_0_0",
            planetId: "planet_0",
            military: [
              {
                kind: "concealed_stack",
                role: "hegemony",
                environId: "env_0_0",
                count: 1,
              },
            ],
            operatives: [],
            missionGroups: [],
            hasInsurgentCamp: false,
            reactionStatus: "not_eligible",
          },
        ],
      },
    ],
  };

  tracker.update(observed, catalog);
  const est = tracker.estimateStackStrength("env_0_0");
  assert.ok(est !== null);
  // u_heg_line (effective province environCombat=4, limit=6) and u_heg_omitted_limit (environCombat=2, undefined -> Infinity > 0)
  // u_heg_zero_in_province (provinceUnitPoolLimits=0) and u_heg_galactic_only (not province tier) MUST be excluded!
  assert.equal(est.minStrength, 2);
  assert.equal(est.maxStrength, 4);

  // Verify Tier 1 (star_system) behavior remains unchanged: uses unitPoolLimits & printed environCombat
  const tier1Catalog = {
    ...catalog,
    ruleset: { ...catalog.ruleset, tier: "star_system" as const },
  };
  const tier1Tracker = new ConcealedStackBeliefTracker("insurgent");
  tier1Tracker.update(observed, tier1Catalog);
  const estTier1 = tier1Tracker.estimateStackStrength("env_0_0");
  assert.ok(estTier1 !== null);
  // On star_system: u_heg_line (combat=3, limit=6) and u_heg_zero_in_province (combat=8, unitPoolLimits=4) are active.
  assert.equal(estTier1.minStrength, 3);
  assert.equal(estTier1.maxStrength, 8);
});

test("ProvinceBeliefTracker 11-field tuple packing, byte budgets (<= 2048 B posterior, <= 64 B treasury, <= 2176 B continuation)", () => {
  const tuple: ProvinceHqHypothesisTuple = {
    environOrdinal: 17,
    revealed: true,
    cooldownHorizonBucket: packCooldownHorizonBucket(299),
    inTransitDestOrdinalOrNull: 23,
    currentTurnRelocationCount: 3,
    courierTransportOrdinalOrNull: 12,
    departureProfileKey: packDepartureProfileKey({
      inTransit: true,
      courierEvasion: 6, // col index 5 ("5-6")
      courierNav: 9, // clamped to 7
      courierDamagedOnDeparture: true,
    }),
    courierDepartureDetected: true,
    courierAlreadyDetected: false,
    courierAttemptBreakOffOnArrival: true,
    courierInterruptedPendingCheckpoint: true,
  };

  assert.equal(tuple.cooldownHorizonBucket, PROVINCE_HQ_COOLDOWN_BUCKET_CAP);
  const flags = packProvinceHqFlags(tuple);
  assert.equal(flags & 0x80, 0, "flags bit7 must be 0");
  const unpackedFlags = unpackProvinceHqFlags(flags);
  assert.deepEqual(unpackedFlags, {
    revealed: true,
    currentTurnRelocationCount: 3,
    courierDepartureDetected: true,
    courierAlreadyDetected: false,
    courierAttemptBreakOffOnArrival: true,
    courierInterruptedPendingCheckpoint: true,
  });

  const unpackedDep = unpackDepartureProfileKey(tuple.departureProfileKey);
  assert.deepEqual(unpackedDep, {
    evasionColumnIndex: 5,
    navRating: 7,
    damagedOnDeparture: true,
  });
  assert.equal(
    packDepartureProfileKey({
      inTransit: false,
      courierEvasion: 6,
      courierNav: 5,
      courierDamagedOnDeparture: true,
    }),
    0,
    "departureProfileKey must be 0 when not in transit",
  );

  // Encode/decode 8-byte entry round-trip
  const encodedOne = encodeProvinceHqPosteriorTable([{ ...tuple, weight: PROVINCE_HQ_BELIEF_WEIGHT_SUM }]);
  assert.equal(encodedOne.byteLength, 8);
  const decodedOne = decodeProvinceHqPosteriorTable(encodedOne);
  assert.equal(decodedOne.length, 1);
  assert.deepEqual(decodedOne[0], { ...tuple, weight: PROVINCE_HQ_BELIEF_WEIGHT_SUM });

  // Saturate with 320 hypotheses + all 4 treasury relocation-count buckets
  const tracker = new ProvinceBeliefTracker("hegemony", {
    agentSeed: "seed_budget_verification_province_w4a4_test",
  });
  const saturated: ProvinceHqPosteriorEntry[] = [];
  for (let i = 0; i < 320; i += 1) {
    saturated.push({
      environOrdinal: i % 80,
      revealed: i % 2 === 0,
      cooldownHorizonBucket: i % 62,
      inTransitDestOrdinalOrNull: PROVINCE_HQ_NULL_ORDINAL,
      currentTurnRelocationCount: i % 4,
      courierTransportOrdinalOrNull: PROVINCE_HQ_NULL_ORDINAL,
      departureProfileKey: 0,
      courierDepartureDetected: false,
      courierAlreadyDetected: false,
      courierAttemptBreakOffOnArrival: false,
      courierInterruptedPendingCheckpoint: false,
      weight: 1000 - i,
    });
  }
  tracker.setRawPosterior(saturated);
  for (let rc = 0; rc <= 3; rc += 1) {
    tracker.setTreasuryForRelocationCount(rc, 12 - rc * 2, rc * 2);
  }

  assert.equal(tracker.getPosterior().length, PROVINCE_HQ_BELIEF_MAX_ENTRIES);
  assert.ok(tracker.getPosteriorByteLength() <= PROVINCE_HQ_BELIEF_MAX_POSTERIOR_BYTES);
  assert.equal(tracker.getPosteriorByteLength(), 2048);
  assert.ok(tracker.getTreasuryByteLength() <= PROVINCE_HQ_BELIEF_MAX_TREASURY_BYTES);

  const continuation = tracker.serializeContinuation();
  assert.ok(continuation.byteLength <= PROVINCE_HQ_BELIEF_MAX_CONTINUATION_BYTES);
  assert.ok(continuation.byteLength <= PROVINCE_HQ_BELIEF_CONTINUATION_BUDGET_BYTES);

  // Binary round-trip
  const restored = new ProvinceBeliefTracker("hegemony");
  restored.deserializeContinuation(continuation);
  assert.deepEqual(restored.getPosterior(), tracker.getPosterior());
  assert.deepEqual(
    restored.getCurrentTurnTreasuryByHypothesis(),
    tracker.getCurrentTurnTreasuryByHypothesis(),
  );

  // Treasury table encode/decode round-trip
  const tBytes = encodeCurrentTurnTreasuryTable(tracker.getCurrentTurnTreasuryByHypothesis());
  assert.ok(tBytes.byteLength <= PROVINCE_HQ_BELIEF_MAX_TREASURY_BYTES);
  assert.deepEqual(
    decodeCurrentTurnTreasuryTable(tBytes),
    tracker.getCurrentTurnTreasuryByHypothesis(),
  );
});

test("ProvinceBeliefTracker top-256 truncation & 65535 largest-remainder rounding with canonical 11-field tie-break", () => {
  // 7 equal-weight tuples: 65535 / 7 = 9362 rem 1 -> earliest canonical tuple gets +1 (9363), rest 9362.
  const seven: ProvinceHqPosteriorEntry[] = [];
  for (let ord = 6; ord >= 0; ord -= 1) {
    seven.push({
      environOrdinal: ord,
      revealed: false,
      cooldownHorizonBucket: 0,
      inTransitDestOrdinalOrNull: PROVINCE_HQ_NULL_ORDINAL,
      currentTurnRelocationCount: 0,
      courierTransportOrdinalOrNull: PROVINCE_HQ_NULL_ORDINAL,
      departureProfileKey: 0,
      courierDepartureDetected: false,
      courierAlreadyDetected: false,
      courierAttemptBreakOffOnArrival: false,
      courierInterruptedPendingCheckpoint: false,
      weight: 10,
    });
  }
  const norm7 = truncateAndRenormalizePosterior(seven);
  assert.equal(norm7.length, 7);
  const sum7 = norm7.reduce((acc, e) => acc + e.weight, 0);
  assert.equal(sum7, PROVINCE_HQ_BELIEF_WEIGHT_SUM);
  // 65535 = 7 * 9362 + 1 -> environOrdinal 0 (canonical smallest) must be the unique 9363 entry.
  assert.equal(norm7[0]!.environOrdinal, 0);
  assert.equal(norm7[0]!.weight, 9363);
  for (let i = 1; i < 7; i += 1) {
    assert.equal(norm7[i]!.weight, 9362);
  }

  // 260 equal-weight tuples -> top-256 keeps ordinals 0..255 (canonical 11-field tuple ascending tie-break)
  // 65535 = 256 * 255 + 255 -> ordinals 0..254 get 256, ordinal 255 gets 255!
  const many: ProvinceHqPosteriorEntry[] = [];
  for (let ord = 259; ord >= 0; ord -= 1) {
    many.push({
      environOrdinal: ord % 254,
      revealed: ord >= 254,
      cooldownHorizonBucket: 0,
      inTransitDestOrdinalOrNull: PROVINCE_HQ_NULL_ORDINAL,
      currentTurnRelocationCount: 0,
      courierTransportOrdinalOrNull: PROVINCE_HQ_NULL_ORDINAL,
      departureProfileKey: 0,
      courierDepartureDetected: false,
      courierAlreadyDetected: false,
      courierAttemptBreakOffOnArrival: false,
      courierInterruptedPendingCheckpoint: false,
      weight: 1,
    });
  }
  const norm256 = truncateAndRenormalizePosterior(many);
  assert.equal(norm256.length, 256);
  assert.equal(
    norm256.reduce((acc, e) => acc + e.weight, 0),
    PROVINCE_HQ_BELIEF_WEIGHT_SUM,
  );
  // Verify every retained entry precedes any dropped entry in canonical 11-field tuple order.
  const sortedExpected = [...many]
    .sort(compareProvinceHqTuple)
    .slice(0, 256);
  const retainedSorted = [...norm256].sort(compareProvinceHqTuple);
  for (let i = 0; i < 256; i += 1) {
    assert.equal(compareProvinceHqTuple(retainedSorted[i]!, sortedExpected[i]!), 0);
  }
});

test("ProvinceBeliefTracker deterministic zero-support recovery round-robin across compatible locations", () => {
  // 10 planets x 4 environs = 40 compatible locations; 3 cooldown buckets x 4 reloc counts = 12 tuples/loc => 480 > 256
  const catalog = makeSyntheticProvinceCatalog(10, 4);
  const observed = makeObservedV2(catalog, {
    hq: {
      mode: "relocatable_extension",
      role: "hegemony",
      hqExists: true,
      destroyed: false,
      excludedPlanetIds: ["planet_0"], // excludes ordinals 0..3; 36 compatible locations remain
      immutableFacts: [],
      nextFactSeq: 1,
    },
  });

  const recovered = recoverZeroSupportHypotheses({
    observed,
    catalog,
    survivingRelocationCounts: [0, 1, 2, 3],
  });

  assert.equal(recovered.length, 256);
  assert.equal(
    recovered.reduce((acc, e) => acc + e.weight, 0),
    PROVINCE_HQ_BELIEF_WEIGHT_SUM,
  );
  // No excluded planet_0 environ (ordinals 0..3) may appear!
  for (const e of recovered) {
    assert.ok(e.environOrdinal >= 4, `Unexpected excluded environOrdinal ${e.environOrdinal}`);
  }
  // Round-robin fairness across all 36 compatible locations (256 / 36 = 7 rem 4 -> each location has 7 or 8 entries!)
  const countsByLoc = new Map<number, number>();
  for (const e of recovered) {
    countsByLoc.set(e.environOrdinal, (countsByLoc.get(e.environOrdinal) ?? 0) + 1);
  }
  assert.equal(countsByLoc.size, 36);
  for (let ord = 4; ord < 40; ord += 1) {
    const c = countsByLoc.get(ord) ?? 0;
    const expected = ord < 8 ? 8 : 7; // first 4 compatible ordinals (4,5,6,7) get the 4 remainder slots
    assert.equal(c, expected, `Location ${ord} count mismatch`);
  }

  // Also test zero-support recovery triggered inside tracker.update() when all prior mass is excluded
  const tracker = new ProvinceBeliefTracker("hegemony");
  tracker.setRawPosterior([
    {
      environOrdinal: 0, // on planet_0, which is excluded in `observed`
      revealed: false,
      cooldownHorizonBucket: 0,
      inTransitDestOrdinalOrNull: PROVINCE_HQ_NULL_ORDINAL,
      currentTurnRelocationCount: 0,
      courierTransportOrdinalOrNull: PROVINCE_HQ_NULL_ORDINAL,
      departureProfileKey: 0,
      courierDepartureDetected: false,
      courierAlreadyDetected: false,
      courierAttemptBreakOffOnArrival: false,
      courierInterruptedPendingCheckpoint: false,
      weight: 100,
    },
  ]);
  tracker.update(observed, catalog);
  const afterRecovery = tracker.getPosterior();
  assert.ok(afterRecovery.length > 0);
  assert.equal(
    afterRecovery.reduce((acc, e) => acc + e.weight, 0),
    PROVINCE_HQ_BELIEF_WEIGHT_SUM,
  );
  assert.ok(afterRecovery.every((e) => e.environOrdinal >= 4));
});

test("ProvinceBeliefTracker latches interruption strictly via isCourierTransitIrreversiblyInterrupted & regenerates BeliefParticles", () => {
  const catalog = makeSyntheticProvinceCatalog(2, 2);
  const index = buildProvinceCatalogIndex(catalog);
  const tracker = new ProvinceBeliefTracker("hegemony", { agentSeed: "seed_courier_latch" });
  tracker.setTreasuryForRelocationCount(1, 7, 2);

  const inTransitHyp: ProvinceHqPosteriorEntry = {
    environOrdinal: 0,
    revealed: false,
    cooldownHorizonBucket: 0,
    inTransitDestOrdinalOrNull: 3,
    currentTurnRelocationCount: 1,
    courierTransportOrdinalOrNull: 0, // tr_courier_0
    departureProfileKey: packDepartureProfileKey({
      inTransit: true,
      courierEvasion: 4,
      courierNav: 3,
      courierDamagedOnDeparture: false,
    }),
    courierDepartureDetected: true,
    courierAlreadyDetected: false,
    courierAttemptBreakOffOnArrival: true,
    courierInterruptedPendingCheckpoint: false,
    weight: 100,
  };
  tracker.setRawPosterior([inTransitHyp]);

  // 1. Non-fatal damage MUST NOT latch interruption
  const latchedDamage = tracker.applyCourierEvent(
    { transportId: "tr_courier_0", damaged: true },
    catalog,
    { 0: "op_pilot_1" },
  );
  assert.equal(latchedDamage, 0);
  assert.equal(tracker.getPosterior()[0]!.courierInterruptedPendingCheckpoint, false);

  // 2. Ownership transfer away from pilot MUST latch interruption
  const latchedTransfer = tracker.applyCourierEvent(
    { transportId: "tr_courier_0", ownerOperativeId: "op_other" },
    catalog,
    { 0: "op_pilot_1" },
  );
  assert.equal(latchedTransfer, 1);
  assert.equal(tracker.getPosterior()[0]!.courierInterruptedPendingCheckpoint, true);

  // 3. Deterministic BeliefParticle regeneration before & after binary compaction
  const rngA = deriveDecisionRng("particle_seed", 1, 0);
  const sampleBefore = tracker.sampleBeliefParticle(rngA, catalog);
  assert.equal(sampleBefore.particle.hqLocationEnvironId, index.environs[0]!.environId);
  assert.equal(sampleBefore.particle.hqInTransitDestinationEnvironId, index.environs[3]!.environId);
  assert.equal(sampleBefore.particle.unobservedRelocationDebits, 2);
  assert.equal(sampleBefore.treasuryFp, 7);
  assert.equal(sampleBefore.courierTransportId, "tr_courier_0");
  assert.equal(sampleBefore.hypothesis.courierInterruptedPendingCheckpoint, true);

  const bytes = tracker.serializeContinuation();
  const compacted = new ProvinceBeliefTracker("hegemony");
  compacted.deserializeContinuation(bytes);
  const rngB = deriveDecisionRng("particle_seed", 1, 0);
  const sampleAfter = compacted.sampleBeliefParticle(rngB, catalog);
  assert.deepEqual(sampleAfter, sampleBefore);

  // 4. Control checkpoint resolves latched interruption -> stays at origin with interruptedCooldown (2)
  compacted.onControlCheckpoint(catalog);
  const postCheckpoint = compacted.getPosterior()[0]!;
  assert.equal(postCheckpoint.environOrdinal, 0);
  assert.equal(postCheckpoint.inTransitDestOrdinalOrNull, PROVINCE_HQ_NULL_ORDINAL);
  assert.equal(postCheckpoint.cooldownHorizonBucket, 2);
  assert.equal(postCheckpoint.departureProfileKey, 0);

  // 5. Turn boundary resets currentTurnRelocationCount to 0
  compacted.onTurnBoundary(2, 10);
  assert.equal(compacted.getPosterior()[0]!.currentTurnRelocationCount, 0);
  assert.deepEqual(compacted.getCurrentTurnTreasuryByHypothesis(), [
    { relocationCount: 0, treasuryFp: 10, unobservedDebits: 0 },
  ]);
});

test("UniformRandomAgentV2 and AggressiveRandomAgentV2 determinism, policy distinction, and foldAgentHistory parity", async () => {
  const catalog = makeSyntheticProvinceCatalog(2, 2);
  const obs0 = makeObservedV2(catalog, { obsSeq: 0, turn: 1 });
  const obs3 = makeObservedV2(catalog, { obsSeq: 3, turn: 2 });
  const publicRules: PublicRules = {
    rulesHash: "rules_hash_w4a4_test",
    ruleset: catalog.ruleset,
    catalog,
  };
  const roleSetup = {
    role: "hegemony" as const,
    campaignId: catalog.manifest.id,
    scenarioId: catalog.scenarioId,
    initialObserved: obs0,
  };
  const profile = {
    difficulty: "standard" as const,
    budget: DEFAULT_WORK_BUDGETS.standard,
  };

  const mixedCandidates: readonly ActionPayload[] = [
    { type: "combat.declare", data: { pass: true } },
    { type: "combat.declare", data: { environId: "env_0_0", declare: true } },
  ];
  const legalSpace = createCandidateLegalActionSpace(mixedCandidates);

  // 1. Policy distinction: AggressiveRandomAgentV2 picks combat.declare (declare: true) far more often than UniformRandomAgentV2
  let uniformAggCount = 0;
  let aggressiveAggCount = 0;
  const uProbe = new UniformRandomAgentV2({ role: "hegemony" });
  const aProbe = new AggressiveRandomAgentV2({ role: "hegemony" });
  uProbe.init(publicRules, roleSetup, profile);
  aProbe.init(publicRules, roleSetup, profile);

  for (let i = 0; i < 120; i += 1) {
    const req = {
      promptOrdinal: i,
      kind: "combat.declare" as const,
      deadlinePhase: "combat",
      context: {},
      legalActions: legalSpace,
      observed: obs0,
    };
    const uRes = await uProbe.decide(
      req,
      createDecisionContext("distinction_seed", 0, i, profile.budget),
    );
    const aRes = await aProbe.decide(
      req,
      createDecisionContext("distinction_seed", 0, i, profile.budget),
    );
    if ((uRes.action.data as Record<string, unknown>)["declare"] === true) uniformAggCount += 1;
    if ((aRes.action.data as Record<string, unknown>)["declare"] === true) aggressiveAggCount += 1;
  }
  assert.ok(
    aggressiveAggCount > uniformAggCount + 20,
    `Expected AggressiveRandomAgentV2 (${aggressiveAggCount}/120) to significantly exceed UniformRandomAgentV2 (${uniformAggCount}/120)`,
  );

  // 2. continuousPlay === snapshotPlusTail === fullRebuild (foldAgentHistory) for BOTH V2 agents
  const events: readonly ObservationEvent[] = [
    { seq: 1, turn: 1, phase: "search", kind: "search.resolved", body: { environId: "env_0_0" } },
    { seq: 2, turn: 1, phase: "combat", kind: "combat.resolved", body: { environId: "env_0_0" } },
    { seq: 3, turn: 2, phase: "search", kind: "turn.started", body: { turn: 2 } },
  ];

  for (const makeAgent of [
    () => new UniformRandomAgentV2({ role: "hegemony" }),
    () => new AggressiveRandomAgentV2({ role: "hegemony" }),
  ]) {
    const obsCtx = createObserveContext("parity_seed", profile.budget.maxBeliefParticles);

    // Continuous play
    const continuous = makeAgent();
    continuous.init(publicRules, roleSetup, profile);
    continuous.observe(
      { role: "hegemony", fromSeq: 1, toSeq: 1, events: [events[0]!], snapshot: obs0 },
      obsCtx,
    );
    const d1 = await continuous.decide(
      {
        promptOrdinal: 1,
        kind: "combat.declare",
        deadlinePhase: "combat",
        context: {},
        legalActions: legalSpace,
        observed: obs0,
      },
      createDecisionContext("parity_seed", 1, 1, profile.budget),
    );
    const midSnap = continuous.snapshot();

    continuous.observe(
      { role: "hegemony", fromSeq: 2, toSeq: 3, events: events.slice(1), snapshot: obs3 },
      obsCtx,
    );
    const d2 = await continuous.decide(
      {
        promptOrdinal: 2,
        kind: "combat.declare",
        deadlinePhase: "combat",
        context: {},
        legalActions: legalSpace,
        observed: obs3,
      },
      createDecisionContext("parity_seed", 3, 2, profile.budget),
    );
    const continuousFinal = continuous.snapshot();

    const records: readonly DecisionRecord[] = [
      { obsSeq: 1, promptOrdinal: 1, action: d1.action, workConsumed: d1.workConsumed, aborted: false, planAfter: d1.planAfter },
      { obsSeq: 3, promptOrdinal: 2, action: d2.action, workConsumed: d2.workConsumed, aborted: false, planAfter: d2.planAfter },
    ];

    // Snapshot + tail restore
    const fromMid = makeAgent();
    fromMid.init(publicRules, roleSetup, profile);
    fromMid.restore(
      midSnap,
      { role: "hegemony", fromSeq: 2, toSeq: 3, events: events.slice(1), snapshot: obs3 },
      [records[1]!],
      obsCtx,
    );
    const snapshotPlusTail = fromMid.snapshot();

    // Full rebuild via foldAgentHistory
    const fullRebuild = foldAgentHistory(
      makeAgent(),
      publicRules,
      roleSetup,
      profile,
      events,
      obs3,
      records,
      obsCtx,
    );

    assert.deepEqual(snapshotPlusTail, continuousFinal);
    assert.deepEqual(fullRebuild, continuousFinal);
  }
});

test("handleAiWorkerMessage round-trip and checkBoundaries zero forbidden transitive edges from engine/ai/worker-entry.ts", async () => {
  assert.equal(isWorkerRoot("engine/ai/worker-entry.ts"), true);

  const catalog = makeSyntheticProvinceCatalog(2, 2);
  const obs0 = makeObservedV2(catalog, { obsSeq: 0, turn: 1 });
  const obs1 = makeObservedV2(catalog, { obsSeq: 1, turn: 1 });
  const publicRules: PublicRules = {
    rulesHash: "rules_hash_worker_test",
    ruleset: catalog.ruleset,
    catalog,
  };
  const profile = {
    difficulty: "standard" as const,
    budget: DEFAULT_WORK_BUDGETS.standard,
  };

  const runtime = createWorkerAiRuntime();
  const ping = await handleAiWorkerMessage(runtime, { type: "ping", requestId: "req_ping" });
  assert.deepEqual(ping, { type: "ok", requestId: "req_ping", op: "ping" });

  const initRes = await handleAiWorkerMessage(runtime, {
    type: "init",
    requestId: "req_init",
    agentKind: "aggressive_random_v2",
    agentSeed: "worker_seed_v1",
    publicRules,
    roleSetup: {
      role: "hegemony",
      campaignId: catalog.manifest.id,
      scenarioId: catalog.scenarioId,
      initialObserved: obs0,
    },
    profile,
  });
  assert.equal(initRes.type, "ok");
  if (initRes.type === "ok") {
    assert.equal(initRes.op, "init");
    assert.ok(
      initRes.provinceBeliefBytes !== undefined &&
        initRes.provinceBeliefBytes <= PROVINCE_HQ_BELIEF_MAX_CONTINUATION_BYTES,
    );
  }

  const obsRes = await handleAiWorkerMessage(runtime, {
    type: "observe",
    requestId: "req_obs",
    batch: {
      role: "hegemony",
      fromSeq: 1,
      toSeq: 1,
      events: [{ seq: 1, turn: 1, phase: "search", kind: "search.resolved", body: {} }],
      snapshot: obs1,
    },
  });
  assert.equal(obsRes.type, "ok");

  const candidates: readonly ActionPayload[] = [
    { type: "hq.sweep", data: { pass: true } },
    { type: "hq.sweep", data: { environId: "env_0_0", mode: "military" } },
  ];
  const decideRes = await handleAiWorkerMessage(runtime, {
    type: "decide",
    requestId: "req_decide_1",
    promptOrdinal: 1,
    kind: "hq.sweep",
    deadlinePhase: "search",
    context: {},
    observed: obs1,
    candidateActions: candidates,
  });
  assert.equal(decideRes.type, "decision");
  if (decideRes.type !== "decision") {
    throw new Error("Expected decision response");
  }

  const snapRes = await handleAiWorkerMessage(runtime, {
    type: "snapshot",
    requestId: "req_snap",
  });
  assert.equal(snapRes.type, "snapshot");
  if (snapRes.type !== "snapshot") {
    throw new Error("Expected snapshot response");
  }
  assert.ok(snapRes.provinceBeliefContinuation instanceof Uint8Array);
  assert.ok(
    snapRes.provinceBeliefContinuation.byteLength <= PROVINCE_HQ_BELIEF_MAX_CONTINUATION_BYTES,
  );

  // Restore into a second fresh worker runtime and confirm identical snapshot & decision
  const runtime2 = createWorkerAiRuntime();
  await handleAiWorkerMessage(runtime2, {
    type: "init",
    requestId: "req_init_2",
    agentKind: "aggressive_random_v2",
    agentSeed: "worker_seed_v1",
    publicRules,
    roleSetup: {
      role: "hegemony",
      campaignId: catalog.manifest.id,
      scenarioId: catalog.scenarioId,
      initialObserved: obs0,
    },
    profile,
  });
  const restoreRes = await handleAiWorkerMessage(runtime2, {
    type: "restore",
    requestId: "req_restore",
    snapshot: snapRes.snapshot,
    tail: { role: "hegemony", fromSeq: 1, toSeq: 1, events: [], snapshot: obs1 },
    tailDecisions: [],
    provinceBeliefContinuation: snapRes.provinceBeliefContinuation,
  });
  assert.equal(restoreRes.type, "ok");

  const decideRes2 = await handleAiWorkerMessage(runtime2, {
    type: "decide",
    requestId: "req_decide_2",
    promptOrdinal: 2,
    kind: "hq.sweep",
    deadlinePhase: "search",
    context: {},
    observed: obs1,
    candidateActions: candidates,
  });
  const decideRes1Next = await handleAiWorkerMessage(runtime, {
    type: "decide",
    requestId: "req_decide_1_next",
    promptOrdinal: 2,
    kind: "hq.sweep",
    deadlinePhase: "search",
    context: {},
    observed: obs1,
    candidateActions: candidates,
  });
  assert.equal(decideRes1Next.type, "decision");
  assert.equal(decideRes2.type, "decision");
  if (decideRes1Next.type === "decision" && decideRes2.type === "decision") {
    assert.deepEqual(decideRes2.result.action, decideRes1Next.result.action);
  }

  // Verify zero forbidden transitive edges from engine/ai/worker-entry.ts via checkBoundaries
  const allViolations = checkBoundaries(process.cwd());
  const workerViolations = allViolations.filter(
    (v) => v.file === "engine/ai/worker-entry.ts" || v.file.startsWith("engine/ai/"),
  );
  assert.deepEqual(
    workerViolations,
    [],
    `Expected zero boundary violations for engine/ai/worker-entry.ts and engine/ai/**, got: ${JSON.stringify(workerViolations)}`,
  );
});
