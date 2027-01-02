import assert from "node:assert/strict";
import test from "node:test";
import { MAX_PUBLIC_ENTITY_SEQ } from "../../engine/core/allocators.js";
import type { ResolutionFrame, ResolutionFrameKind } from "../../engine/core/frames.js";
import {
  checkStateInvariants,
  validateRevealGrants,
  type EventPrefixDigest,
} from "../../engine/core/invariants.js";
import { createRng } from "../../engine/core/rng.js";
import { createRngV2 } from "../../engine/core/rng-v2.js";
import type {
  GameState,
  OperativeState,
  ProvinceStateSlice,
  SequenceAllocators,
  StarSystemBoardState,
  TransportState,
  UnitState,
} from "../../engine/core/state.js";

function makeProvinceSlice(): ProvinceStateSlice {
  return {
    clock: {
      gameTurn: 1,
      strategicStage: "player_turn",
      playerTurnOrdinal: 1,
      turnSlot: 1,
      activeRole: "insurgent",
      phase: "interplanetary_movement",
      segment: "main",
      interruptStack: [],
    },
  };
}

function makeBaseAllocators(province: boolean): SequenceAllocators {
  const base = {
    nextPromptSeq: 10,
    nextEventSeq: 10,
    nextFrameSeq: 10,
    nextGrantSeq: 10,
    nextEntitySeq: 10,
  };
  if (!province) {
    return base;
  }
  return {
    ...base,
    nextPrivateEntitySeqByRole: {
      insurgent: { hq: 5, mod: 5, reveal: 5, reinf: 5 },
      hegemony: { hq: 5, mod: 5, reveal: 5, reinf: 5 },
    },
    nextPrivateFrameSeqByRole: {
      insurgent: 5,
      hegemony: 5,
    },
  };
}

function makeBoard(province: boolean, overrides: Partial<StarSystemBoardState> = {}): StarSystemBoardState {
  const base: StarSystemBoardState = {
    activeTurnPhase: province ? "interplanetary_movement" : "movement",
    ...(province ? { province: makeProvinceSlice() } : {}),
    turnLimit: 10,
    planets: {
      planet_01: {
        id: "planet_01",
        controlState: "hegemony_controlled",
        loyalty: 0,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environIds: ["env_01", "env_02"],
      },
    },
    environs: {
      env_01: {
        id: "env_01",
        planetId: "planet_01",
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
      env_02: {
        id: "env_02",
        planetId: "planet_01",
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
    },
    units: {
      unit_insurgent_1: {
        id: "unit_insurgent_1",
        templateId: "tpl_militia",
        role: "insurgent",
        environId: "env_01",
        status: "on_map",
        originEnvironId: "env_01",
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
      },
      unit_hegemony_2: {
        id: "unit_hegemony_2",
        templateId: "tpl_line",
        role: "hegemony",
        environId: "env_02",
        status: "on_map",
        originEnvironId: "env_02",
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
      },
    },
    operatives: {
      op_01: {
        id: "op_01",
        role: "insurgent",
        environId: "env_01",
        lane: "military_stack",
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
    possessions: {},
    transports: {
      tr_01: {
        id: "tr_01",
        role: "insurgent",
        zone: "on_map",
        environId: "env_01",
        ownerOperativeId: "op_01",
        damaged: false,
        movedThisSegment: false,
      },
    },
    missionGroups: {},
    intelObjective: { insurgent: false, hegemony: false },
    startingOperativeCountByRole: { insurgent: 1, hegemony: 0 },
    queuedReinforcements: [],
    oncePerGameCreaturesUsed: [],
    itemRespondOptOutsByRole: { insurgent: [], hegemony: [] },
    outcome: null,
    allocators: makeBaseAllocators(province),
  };
  return { ...base, ...overrides };
}

function makeState(province: boolean, overrides: Partial<GameState> = {}): GameState {
  const rng = (province ? createRngV2(42) : createRng(42)) as GameState["rng"];
  return {
    campaignId: "test-campaign",
    scenarioId: province ? "scn_province" : "scn_star_system",
    revision: 1,
    turn: 2,
    phase: province ? "interplanetary_movement" : "movement",
    rng,
    pendingDecisions: [],
    secretBase: { locationId: null, revealed: false },
    actionLog: [],
    board: makeBoard(province),
    frameStack: [],
    events: [],
    eventVisibilityBySeq: {},
    revealGrants: [],
    lastKnownByRole: { insurgent: [], hegemony: [] },
    actionDeck: {
      drawPile: ["c1", "c2"],
      discardPile: [],
      resolving: [],
      reservedBonusBatches: {},
    },
    ...overrides,
  };
}

test("Province IN_TRANSIT_ALLOWED_FRAMES permits in_transit entities and rejects them on non-transit frames", () => {
  const transitKinds: readonly ResolutionFrameKind[] = [
    "province_drift_recovery",
    "province_offmap_entry",
    "province_interplanetary_move",
    "province_transit_interrupt",
    "province_landing_blockade",
  ];

  const inTransitUnit: UnitState = {
    id: "unit_insurgent_3",
    templateId: "tpl_fleet",
    role: "insurgent",
    environId: null,
    status: "in_transit",
    originEnvironId: null,
    movedThisSegment: true,
    reactedThisSegment: false,
    revealed: false,
  };

  for (const kind of transitKinds) {
    const frame = { kind, frameId: "province_move_1" } as ResolutionFrame;
    const state = makeState(true, {
      board: makeBoard(true, {
        units: { ...makeBoard(true).units, [inTransitUnit.id]: inTransitUnit },
      }),
      frameStack: [frame],
    });
    const res = checkStateInvariants(state);
    assert.equal(res.ok, true, `Expected ${kind} to allow in_transit unit`);
  }

  const nonTransitState = makeState(true, {
    board: makeBoard(true, {
      units: { ...makeBoard(true).units, [inTransitUnit.id]: inTransitUnit },
    }),
    frameStack: [{ kind: "province_space_combat", frameId: "province_space_combat_1" }],
  });
  const badRes = checkStateInvariants(nonTransitState);
  assert.equal(badRes.ok, false);
  if (!badRes.ok) {
    assert.equal(badRes.violations.some((v) => v.code === "STRANDED_IN_TRANSIT"), true);
  }
});

test("validateRevealGrants accepts valid end_of_hyperjump and rejects empty/oversized transitId", () => {
  const board = makeBoard(true);

  const valid = validateRevealGrants(
    [
      {
        id: "grant_1",
        targetEntityId: "unit_hegemony_2",
        viewerRole: "insurgent",
        expiry: { kind: "end_of_hyperjump", transitId: "x".repeat(64) },
      },
    ],
    board,
  );
  assert.deepEqual(valid, []);

  const emptyTransit = validateRevealGrants(
    [
      {
        id: "grant_2",
        targetEntityId: "unit_hegemony_2",
        viewerRole: "insurgent",
        expiry: { kind: "end_of_hyperjump", transitId: "" },
      },
    ],
    board,
  );
  assert.equal(emptyTransit.some((v) => v.code === "REVEAL_GRANT_INVALID"), true);

  const oversizedTransit = validateRevealGrants(
    [
      {
        id: "grant_3",
        targetEntityId: "unit_hegemony_2",
        viewerRole: "insurgent",
        expiry: { kind: "end_of_hyperjump", transitId: "t".repeat(65) },
      },
    ],
    board,
  );
  assert.equal(oversizedTransit.some((v) => v.code === "REVEAL_GRANT_INVALID"), true);
});

test("RNG v3 9-domain + hqSubCounters acceptance and corruption rejection", () => {
  const validProvince = makeState(true);
  assert.equal(checkStateInvariants(validProvince).ok, true);

  const validTier1 = makeState(false);
  assert.equal(checkStateInvariants(validTier1).ok, true);

  // Corrupted hqSubCounters (negative counter)
  const rngV3 = createRngV2(99);
  const badCounters = makeState(true, {
    rng: {
      ...rngV3,
      hqSubCounters: { courier: -1, sweep: 0, exclusions: 0 },
    } as unknown as GameState["rng"],
  });
  const counterRes = checkStateInvariants(badCounters);
  assert.equal(counterRes.ok, false);
  if (!counterRes.ok) {
    assert.equal(counterRes.violations.some((v) => v.code === "INVALID_RNG_STATE"), true);
  }

  // Corrupted hq domain stream (all-zero words)
  const badHqDomain = makeState(true, {
    rng: {
      ...rngV3,
      streams: {
        ...rngV3.streams,
        hq: {
          s: [
            "0000000000000000",
            "0000000000000000",
            "0000000000000000",
            "0000000000000000",
          ],
          draws: 0,
        },
      },
    } as unknown as GameState["rng"],
  });
  const domainRes = checkStateInvariants(badHqDomain);
  assert.equal(domainRes.ok, false);
  if (!domainRes.ok) {
    assert.equal(domainRes.violations.some((v) => v.code === "INVALID_RNG_STATE"), true);
  }
});

test("Private allocator prv_* IDs accepted on Province with bounds and rejected on Tier 1", () => {
  const provinceBoard = makeBoard(true, {
    operatives: {
      op_01: {
        ...makeBoard(true).operatives["op_01"]!,
        activeModifiers: [
          {
            id: "prv_insurgent_mod_4",
            sourceId: "op_01",
            stat: "combat",
            delta: 1,
            duration: "phase",
            appliesTo: "owner",
          },
        ],
      },
    },
    queuedReinforcements: [
      {
        id: "prv_hegemony_reinf_3",
        role: "hegemony",
        unitTemplateId: "tpl_line",
        count: 1,
        source: "turn",
      },
    ],
  });

  const validProvince = makeState(true, {
    board: provinceBoard,
    revealGrants: [
      {
        id: "prv_insurgent_reveal_2",
        targetEntityId: "unit_hegemony_2",
        viewerRole: "insurgent",
        expiry: { kind: "end_of_hyperjump", transitId: "prv_insurgent_hq_1" },
      },
    ],
    frameStack: [{ kind: "province_hq_transit", frameId: "prv_frame_hegemony_4" }],
  });
  assert.equal(checkStateInvariants(validProvince).ok, true);

  // Exceeding private allocator bound on Province fails
  const outOfBounds = makeState(true, {
    board: provinceBoard,
    revealGrants: [
      {
        id: "prv_insurgent_reveal_5",
        targetEntityId: "unit_hegemony_2",
        viewerRole: "insurgent",
        expiry: { kind: "permanent" },
      },
    ],
  });
  const boundRes = checkStateInvariants(outOfBounds);
  assert.equal(boundRes.ok, false);
  if (!boundRes.ok) {
    assert.equal(boundRes.violations.some((v) => v.code === "ALLOCATOR_BOUND_VIOLATION"), true);
  }

  // Wrong private subKind on Province fails (e.g., hq subKind on modifier)
  const wrongSubKind = makeState(true, {
    board: makeBoard(true, {
      operatives: {
        op_01: {
          ...makeBoard(true).operatives["op_01"]!,
          activeModifiers: [
            {
              id: "prv_insurgent_hq_1",
              sourceId: "op_01",
              stat: "combat",
              delta: 1,
              duration: "phase",
              appliesTo: "owner",
            },
          ],
        },
      },
    }),
  });
  const kindRes = checkStateInvariants(wrongSubKind);
  assert.equal(kindRes.ok, false);
  if (!kindRes.ok) {
    assert.equal(kindRes.violations.some((v) => v.code === "ALLOCATOR_PRIVATE_KIND_MISMATCH"), true);
  }

  // Tier 1 rejects prv_* in revealGrants, modifiers, reinforcements, and frameStack
  const tier1WithPrv = makeState(false, {
    board: makeBoard(false, {
      operatives: {
        op_01: {
          ...makeBoard(false).operatives["op_01"]!,
          activeModifiers: [
            {
              id: "prv_insurgent_mod_1",
              sourceId: "op_01",
              stat: "combat",
              delta: 1,
              duration: "phase",
              appliesTo: "owner",
            },
          ],
        },
      },
      queuedReinforcements: [
        {
          id: "prv_hegemony_reinf_1",
          role: "hegemony",
          unitTemplateId: "tpl_line",
          count: 1,
          source: "turn",
        },
      ],
    }),
    revealGrants: [
      {
        id: "prv_insurgent_reveal_1",
        targetEntityId: "unit_hegemony_2",
        viewerRole: "insurgent",
        expiry: { kind: "permanent" },
      },
    ],
    frameStack: [{ kind: "movement", frameId: "prv_frame_insurgent_1" } as unknown as ResolutionFrame],
  });
  const tier1Res = checkStateInvariants(tier1WithPrv);
  assert.equal(tier1Res.ok, false);
  if (!tier1Res.ok) {
    const forbidden = tier1Res.violations.filter(
      (v) => v.code === "ALLOCATOR_PRIVATE_ID_FORBIDDEN_ON_TIER1",
    );
    assert.equal(forbidden.length >= 4, true);
  }
});

test("sub_<templateId>_<seq> bounds and nextEntitySeq <= MAX_PUBLIC_ENTITY_SEQ enforcement", () => {
  const subOp: OperativeState = {
    id: "sub_tpl_scout_9",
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
    isSubstitute: true,
  };

  const validSub = makeState(true, {
    board: makeBoard(true, {
      operatives: { ...makeBoard(true).operatives, [subOp.id]: subOp },
    }),
  });
  assert.equal(checkStateInvariants(validSub).ok, true);

  const outOfBoundSub = makeState(true, {
    board: makeBoard(true, {
      operatives: { ...makeBoard(true).operatives, [subOp.id]: subOp },
      allocators: { ...makeBaseAllocators(true), nextEntitySeq: 9 },
    }),
  });
  const subRes = checkStateInvariants(outOfBoundSub);
  assert.equal(subRes.ok, false);
  if (!subRes.ok) {
    assert.equal(subRes.violations.some((v) => v.code === "ALLOCATOR_BOUND_VIOLATION"), true);
  }

  const atCap = makeState(true, {
    board: makeBoard(true, {
      allocators: { ...makeBaseAllocators(true), nextEntitySeq: MAX_PUBLIC_ENTITY_SEQ },
    }),
  });
  assert.equal(checkStateInvariants(atCap).ok, true);

  const overCap = makeState(true, {
    board: makeBoard(true, {
      allocators: { ...makeBaseAllocators(true), nextEntitySeq: MAX_PUBLIC_ENTITY_SEQ + 1 },
    }),
  });
  const capRes = checkStateInvariants(overCap);
  assert.equal(capRes.ok, false);
  if (!capRes.ok) {
    assert.equal(capRes.violations.some((v) => v.code === "ALLOCATOR_BOUND_VIOLATION"), true);
  }
});

test("Widened Province UnitState.status and TransportState.zone accepted on Province and rejected on Tier 1", () => {
  const provinceStatuses = ["in_orbit", "in_drift", "loaded_cargo", "off_map_reserve"] as const;
  for (const status of provinceStatuses) {
    const unit: UnitState = {
      id: "unit_insurgent_4",
      templateId: "tpl_fleet",
      role: "insurgent",
      environId: null,
      status,
      originEnvironId: null,
      movedThisSegment: false,
      reactedThisSegment: false,
      revealed: false,
      ...(status === "in_orbit" ? { planetId: "planet_01" } : {}),
      ...(status === "loaded_cargo" ? { carrierUnitId: "unit_insurgent_1" } : {}),
    };

    const provState = makeState(true, {
      board: makeBoard(true, {
        units: { ...makeBoard(true).units, [unit.id]: unit },
      }),
    });
    assert.equal(checkStateInvariants(provState).ok, true, `Province should accept unit status ${status}`);

    const tier1State = makeState(false, {
      board: makeBoard(false, {
        units: { ...makeBoard(false).units, [unit.id]: unit },
      }),
    });
    const tier1Res = checkStateInvariants(tier1State);
    assert.equal(tier1Res.ok, false, `Tier 1 must reject unit status ${status}`);
    if (!tier1Res.ok) {
      assert.equal(tier1Res.violations.some((v) => v.code === "UNIT_INVALID_ENUM"), true);
    }
  }

  const provinceZones = ["in_orbit", "in_drift"] as const;
  for (const zone of provinceZones) {
    const tr: TransportState = {
      id: "tr_02",
      role: "insurgent",
      zone,
      environId: null,
      ownerOperativeId: null,
      damaged: false,
      movedThisSegment: false,
      ...(zone === "in_orbit" ? { planetId: "planet_01" } : {}),
    };

    const provState = makeState(true, {
      board: makeBoard(true, {
        transports: { ...makeBoard(true).transports, [tr.id]: tr },
      }),
    });
    assert.equal(checkStateInvariants(provState).ok, true, `Province should accept transport zone ${zone}`);

    const tier1State = makeState(false, {
      board: makeBoard(false, {
        transports: { ...makeBoard(false).transports, [tr.id]: tr },
      }),
    });
    const tier1Res = checkStateInvariants(tier1State);
    assert.equal(tier1Res.ok, false, `Tier 1 must reject transport zone ${zone}`);
    if (!tier1Res.ok) {
      assert.equal(tier1Res.violations.some((v) => v.code === "TRANSPORT_INVALID_ENUM"), true);
    }
  }
});

test("Compacted-prefix eventPrefixDigest validation, tamper rejection, and suffix-shifted visibility lookup", () => {
  const digest: EventPrefixDigest = {
    prefixChainHash: "a".repeat(64),
    compactedEventCount: 5,
    lastCompactedSeq: 5,
    visibleCountByRole: { insurgent: 3, hegemony: 4 },
    retainedCausalSeqsByRole: { insurgent: [1, 3], hegemony: [2, 4, 5] },
    lastKnownEvidenceByRole: {
      insurgent: [
        {
          entityId: "unit_hegemony_2",
          observedSeq: 2,
          observedTurn: 1,
          occurredAtVisibility: "public",
          attributedEnvirons: ["env_02"],
          corroboratedDynamicFacts: { revealed: true },
        },
      ],
      hegemony: [],
    },
  };

  const baseCompactedState = makeState(true, {
    turn: 2,
    events: [
      {
        id: "evt_6",
        seq: 6,
        turn: 2,
        phase: "interplanetary_movement",
        kind: "movement.private",
        actorRole: "hegemony",
        visibility: "hegemony",
        payload: {},
      },
      {
        id: "evt_7",
        seq: 7,
        turn: 2,
        phase: "interplanetary_movement",
        kind: "combat.public",
        actorRole: "insurgent",
        visibility: "public",
        payload: {},
      },
    ],
    eventVisibilityBySeq: {
      7: { insurgent: [], hegemony: [] },
    },
    lastKnownByRole: {
      insurgent: [
        {
          entityId: "unit_hegemony_2",
          observedTurn: 1,
          observedSeq: 2,
          observedEnviron: "env_02",
          disclosedFacts: { revealed: true },
        },
        {
          entityId: "op_01",
          observedTurn: 2,
          observedSeq: 4, // 3 compacted + 1st suffix visible event (seq 7)
          observedEnviron: "env_01",
          disclosedFacts: {},
        },
      ],
      hegemony: [],
    },
  });

  // Clean pass
  assert.equal(checkStateInvariants(baseCompactedState, { eventPrefixDigest: digest }).ok, true);

  // nextEventSeq <= lastCompactedSeq rejected
  const badNextEvent = makeState(true, {
    ...baseCompactedState,
    events: [],
    eventVisibilityBySeq: {},
    lastKnownByRole: { insurgent: [], hegemony: [] },
    board: makeBoard(true, {
      allocators: { ...makeBaseAllocators(true), nextEventSeq: 5 },
    }),
  });
  const nextEventRes = checkStateInvariants(badNextEvent, { eventPrefixDigest: digest });
  assert.equal(nextEventRes.ok, false);
  if (!nextEventRes.ok) {
    assert.equal(nextEventRes.violations.some((v) => v.code === "ALLOCATOR_BOUND_VIOLATION"), true);
  }

  // Tampered entityId in lastKnownEvidenceByRole rejected
  const tamperedEntityDigest: EventPrefixDigest = {
    ...digest,
    lastKnownEvidenceByRole: {
      ...digest.lastKnownEvidenceByRole,
      insurgent: [
        {
          ...digest.lastKnownEvidenceByRole.insurgent[0]!,
          entityId: "unit_insurgent_1",
        },
      ],
    },
  };
  const entityTamperRes = checkStateInvariants(baseCompactedState, {
    eventPrefixDigest: tamperedEntityDigest,
  });
  assert.equal(entityTamperRes.ok, false);
  if (!entityTamperRes.ok) {
    assert.equal(
      entityTamperRes.violations.some((v) => v.code === "LAST_KNOWN_COMPACTED_EVIDENCE_MISMATCH"),
      true,
    );
  }

  // Tampered observedTurn in lastKnownEvidenceByRole rejected
  const tamperedTurnDigest: EventPrefixDigest = {
    ...digest,
    lastKnownEvidenceByRole: {
      ...digest.lastKnownEvidenceByRole,
      insurgent: [
        {
          ...digest.lastKnownEvidenceByRole.insurgent[0]!,
          observedTurn: 2,
        },
      ],
    },
  };
  const turnTamperRes = checkStateInvariants(baseCompactedState, {
    eventPrefixDigest: tamperedTurnDigest,
  });
  assert.equal(turnTamperRes.ok, false);
  if (!turnTamperRes.ok) {
    assert.equal(turnTamperRes.violations.some((v) => v.code === "LAST_KNOWN_INVALID_TURN"), true);
  }

  // Tampered attributedEnvirons in lastKnownEvidenceByRole rejected
  const tamperedEnvDigest: EventPrefixDigest = {
    ...digest,
    lastKnownEvidenceByRole: {
      ...digest.lastKnownEvidenceByRole,
      insurgent: [
        {
          ...digest.lastKnownEvidenceByRole.insurgent[0]!,
          attributedEnvirons: ["env_01"],
        },
      ],
    },
  };
  const envTamperRes = checkStateInvariants(baseCompactedState, {
    eventPrefixDigest: tamperedEnvDigest,
  });
  assert.equal(envTamperRes.ok, false);
  if (!envTamperRes.ok) {
    assert.equal(
      envTamperRes.violations.some((v) => v.code === "LAST_KNOWN_COMPACTED_EVIDENCE_MISMATCH"),
      true,
    );
  }

  // Suffix-shifted visibility lookup: concealing unit_hegemony_2 at suffix event seq 7 rejects observedSeq 4
  const concealedSuffixState = makeState(true, {
    ...baseCompactedState,
    eventVisibilityBySeq: {
      7: { insurgent: ["unit_hegemony_2"], hegemony: [] },
    },
    lastKnownByRole: {
      insurgent: [
        {
          entityId: "unit_hegemony_2",
          observedTurn: 2,
          observedSeq: 4, // maps to suffix visibleEvents[4 - 3 - 1] = seq 7
          observedEnviron: "env_02",
          disclosedFacts: {},
        },
      ],
      hegemony: [],
    },
  });
  const suffixVisRes = checkStateInvariants(concealedSuffixState, { eventPrefixDigest: digest });
  assert.equal(suffixVisRes.ok, false);
  if (!suffixVisRes.ok) {
    assert.equal(
      suffixVisRes.violations.some((v) => v.code === "LAST_KNOWN_UNAUTHORIZED_FACT"),
      true,
    );
  }
});
