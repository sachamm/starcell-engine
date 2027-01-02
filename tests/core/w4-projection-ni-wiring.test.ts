import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { UnitTemplateDef } from "../../engine/core/campaign.js";
import type { PublicCatalog } from "../../engine/core/catalog.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG, type RulesetConfig } from "../../engine/core/config.js";
import type { DomainEvent, RevealGrant } from "../../engine/core/events.js";
import type { OperativeCombatFrame, ResolutionFrame, SearchFrame } from "../../engine/core/frames.js";
import { LocalGameHost } from "../../engine/core/host.js";
import {
  createObservationDeltaEvent,
  foldObservations,
  MAX_DISCLOSED_POSSESSIONS_PER_ROLE,
  reduceDisclosedPossessionsFromEvents,
  type ObservedStateV2,
} from "../../engine/core/observation.js";
import { projectEnvironMilitary } from "../../engine/core/projection/military.js";
import { projectPromptContext, projectPrompts } from "../../engine/core/projection/prompts.js";
import { projectProvinceSlice } from "../../engine/core/projection/province.js";
import { createRngForTier } from "../../engine/core/rng-adapter.js";
import type { GameState, StarSystemBoardState, UnitState } from "../../engine/core/state.js";
import { createStarSystemPhaseDriver } from "../../engine/rules/phases.js";
import type { RuleContext } from "../../engine/rules/contracts.js";

const PROVINCE_RULESET: RulesetConfig = {
  ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
  tier: "province",
  hqMode: "relocatable_extension",
};

const TIER1_RULESET: RulesetConfig = {
  ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
  tier: "star_system",
  hqMode: "disabled",
};

const UNIT_TEMPLATES: readonly UnitTemplateDef[] = [
  {
    id: "tpl_heg_militia",
    name: "Sector Militia",
    role: "hegemony",
    category: "militia",
    environCombat: 1,
    spaceCombat: 0,
    mobile: false,
    hiddenStrength: false,
    forcePointCost: 1,
    availableTiers: ["star_system", "province"],
  },
  {
    id: "tpl_heg_line",
    name: "Line Regiment",
    role: "hegemony",
    category: "line",
    environCombat: 3,
    spaceCombat: 2,
    mobile: true,
    hiddenStrength: true,
    forcePointCost: 3,
    availableTiers: ["star_system", "province"],
  },
  {
    id: "tpl_ins_cell",
    name: "Civic Cell",
    role: "insurgent",
    category: "insurgent_garrison",
    environCombat: 1,
    spaceCombat: 0,
    mobile: false,
    hiddenStrength: true,
    forcePointCost: 1,
    availableTiers: ["star_system", "province"],
  },
];

function makeCatalog(ruleset: RulesetConfig): PublicCatalog {
  return {
    campaignId: "cmp_w4_test",
    scenarioId: "scn_w4_test",
    ruleset,
    systems: [
      {
        id: "sys_01",
        name: "Alpha System",
        planets: [
          {
            id: "pln_01",
            name: "Alpha Prime",
            systemId: "sys_01",
            environs: [
              { id: "env_01", planetId: "pln_01", name: "Core City", environType: "urban", size: 3, coupRating: 2, hidingCapacity: 2, searchModifier: 0, actionSection: "urban" },
              { id: "env_02", planetId: "pln_01", name: "Outer Wilds", environType: "wild", size: 2, coupRating: null, hidingCapacity: 3, searchModifier: -1, actionSection: "wild" },
            ],
          },
        ],
      },
    ],
    characters: [
      { id: "op_ins_1", name: "Insurgent Alpha", role: "insurgent", combat: 3, endurance: 4, intelligence: 3, diplomacy: 2, navigation: 2, leadership: 1, hiding: 3, evasion: 2 },
      { id: "op_ins_2", name: "Insurgent Beta", role: "insurgent", combat: 2, endurance: 3, intelligence: 4, diplomacy: 1, navigation: 1, leadership: 0, hiding: 2, evasion: 1 },
      { id: "op_heg_1", name: "Hegemony Alpha", role: "hegemony", combat: 3, endurance: 4, intelligence: 3, diplomacy: 2, navigation: 2, leadership: 1, hiding: 2, evasion: 2 },
    ],
    units: [...UNIT_TEMPLATES],
    possessions: [
      { id: "pos_alpha", name: "Alpha Kit", nonRepairable: false, modes: [], classificationByProfile: { faq: { kind: "device", countsAsPassenger: false, maxPerOperative: null }, as_printed: { kind: "device", countsAsPassenger: false, maxPerOperative: null } } },
      { id: "pos_beta", name: "Beta Kit", nonRepairable: true, modes: [], classificationByProfile: { faq: { kind: "device", countsAsPassenger: false, maxPerOperative: null }, as_printed: { kind: "device", countsAsPassenger: false, maxPerOperative: null } } },
      { id: "pos_gamma", name: "Gamma Kit", nonRepairable: false, modes: [], classificationByProfile: { faq: { kind: "device", countsAsPassenger: false, maxPerOperative: null }, as_printed: { kind: "device", countsAsPassenger: false, maxPerOperative: null } } },
    ],
    transports: [
      { id: "trp_01", name: "Courier Skiff", role: "insurgent", passengerCapacity: 2, offense: 1, shields: 2, evasion: 2, navigation: 3, reusableReplacementPool: false },
    ],
    missions: [
      { id: "mis_p", code: "P", name: "Gain Possession", allowedForCamp: false, allowedRoles: ["insurgent", "hegemony"], minLetters: 1, maxLetters: 2 },
      { id: "mis_i", code: "I", name: "Gather Intel", allowedForCamp: true, allowedRoles: ["insurgent", "hegemony"], minLetters: 1, maxLetters: 2 },
    ],
  } as unknown as PublicCatalog;
}

function makeBaseBoard(options: {
  readonly isProvince: boolean;
  readonly overrides?: Partial<StarSystemBoardState>;
  readonly provinceOverrides?: Partial<NonNullable<StarSystemBoardState["province"]>>;
}): StarSystemBoardState {
  const base: StarSystemBoardState = {
    activeTurnPhase: options.isProvince ? "interplanetary_movement" : "movement",
    turnLimit: 6,
    planets: {
      pln_01: {
        id: "pln_01",
        controlState: "hegemony_controlled",
        loyalty: 1,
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
        planetId: "pln_01",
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
        planetId: "pln_01",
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
      unit_1: {
        id: "unit_1",
        templateId: "tpl_heg_line",
        role: "hegemony",
        environId: "env_01",
        status: "on_map",
        originEnvironId: "env_01",
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
        creationOrdinal: 1,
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
      op_ins_2: {
        id: "op_ins_2",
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
    possessions: {
      pos_gamma: { id: "pos_gamma", zone: "owned", ownerOperativeId: "op_ins_1", confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null },
      pos_alpha: { id: "pos_alpha", zone: "owned", ownerOperativeId: "op_ins_1", confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null },
      pos_beta: { id: "pos_beta", zone: "owned", ownerOperativeId: "op_heg_1", confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null },
    },
    transports: {
      trp_01: { id: "trp_01", role: "insurgent", zone: "on_map", environId: "env_01", ownerOperativeId: "op_ins_1", damaged: false, movedThisSegment: false },
    },
    missionGroups: {},
    intelObjective: { insurgent: false, hegemony: false },
    startingOperativeCountByRole: { insurgent: 2, hegemony: 1 },
    queuedReinforcements: [],
    oncePerGameCreaturesUsed: [],
    itemRespondOptOutsByRole: { insurgent: [], hegemony: [] },
    outcome: null,
    allocators: {
      nextPromptSeq: 1,
      nextEventSeq: 1,
      nextFrameSeq: 1,
      nextGrantSeq: 1,
      nextEntitySeq: 10,
    },
    ...(options.isProvince
      ? {
          province: {
            hq: {
              mode: "relocatable_extension",
              locationEnvironId: "env_02",
              locationPlanetId: "pln_01",
              destroyed: false,
              hqRevealed: false,
              inTransit: null,
              cooldownRemainingPlayerTurns: 0,
              insurgentPrivateBalance: 7,
              excludedPlanetIds: ["pln_01"],
              hegemonyImmutableFacts: [
                { id: "fact_1", kind: "sweep_negative", turn: 1, playerTurnOrdinal: 1, planetId: "pln_01", environId: "env_01", text: "No base detected." },
              ],
              nextFactSeq: 2,
            },
            economy: {
              forcePointsByRole: { insurgent: 7, hegemony: 12 },
              poolRemainingByTemplate: {
                tpl_heg_militia: 10,
                tpl_heg_line: 6,
                tpl_ins_cell: 8,
              },
              pendingPurchases: [],
              dueReinforcements: [],
              deferredReinforcements: [],
            },
            orbits: {},
            driftStacks: {},
            sovereigns: {},
            pendingDominoQueue: [],
            pendingOffMapEntryByRole: {},
            openFleetBattleFoughtPlanetIds: [],
            resolvingMissionEnvironId: null,
            clock: {
              gameTurn: 1,
              strategicStage: "player_turn",
              playerTurnOrdinal: 1,
              turnSlot: 1,
              activeRole: "insurgent",
              phase: "interplanetary_movement",
              segment: "interplanetary_movement",
              interruptStack: [],
            },
            ...options.provinceOverrides,
          },
        }
      : {}),
    ...options.overrides,
  };
  return base;
}

function makeHostState(options: {
  readonly isProvince: boolean;
  readonly boardOverrides?: Partial<StarSystemBoardState>;
  readonly provinceOverrides?: Partial<NonNullable<StarSystemBoardState["province"]>>;
  readonly revealGrants?: readonly RevealGrant[];
  readonly frameStack?: readonly ResolutionFrame[];
  readonly events?: readonly DomainEvent[];
  readonly activeDecisionWindow?: GameState["activeDecisionWindow"];
}): GameState {
  return {
    campaignId: "cmp_w4_test",
    scenarioId: "scn_w4_test",
    revision: 0,
    turn: 1,
    phase: options.isProvince ? "active_operations" : "operations",
    activeTurnRole: "insurgent",
    rng: createRngForTier(options.isProvince ? "province" : "star_system", "a".repeat(options.isProvince ? 64 : 32)),
    pendingDecisions: [],
    secretBase: { locationId: "env_02", revealed: false },
    actionLog: [],
    board: makeBaseBoard({
      isProvince: options.isProvince,
      ...(options.boardOverrides ? { overrides: options.boardOverrides } : {}),
      ...(options.provinceOverrides ? { provinceOverrides: options.provinceOverrides } : {}),
    }),
    ...(options.revealGrants ? { revealGrants: options.revealGrants } : {}),
    ...(options.frameStack ? { frameStack: options.frameStack } : {}),
    ...(options.events ? { events: options.events } : {}),
    ...(options.activeDecisionWindow !== undefined ? { activeDecisionWindow: options.activeDecisionWindow } : {}),
  };
}

function createHost(state: GameState, isProvince: boolean): LocalGameHost {
  const ruleset = isProvince ? PROVINCE_RULESET : TIER1_RULESET;
  return new LocalGameHost(state, {
    catalog: makeCatalog(ruleset),
  });
}

describe("W4A-3 Province V2 projection & noninterference wiring", () => {
  test("1. Temporary reveal lifetimes project viewer-local opaque aliases strictly on Province and omit on Tier 1", () => {
    const grantsA: RevealGrant[] = [
      { id: "grant_1", viewerRole: "insurgent", targetEntityId: "unit_1", expiry: { kind: "end_of_hyperjump", transitId: "transit_1" } },
      { id: "grant_2", viewerRole: "insurgent", targetEntityId: "unit_1", expiry: { kind: "end_of_search", searchId: "search_1" } },
      { id: "grant_3", viewerRole: "insurgent", targetEntityId: "unit_1", expiry: { kind: "end_of_combat", combatId: "combat_1" } },
    ];
    const grantsB: RevealGrant[] = [
      { id: "grant_1", viewerRole: "insurgent", targetEntityId: "unit_1", expiry: { kind: "end_of_hyperjump", transitId: "transit_99" } },
      { id: "grant_2", viewerRole: "insurgent", targetEntityId: "unit_1", expiry: { kind: "end_of_search", searchId: "search_88" } },
      { id: "grant_3", viewerRole: "insurgent", targetEntityId: "unit_1", expiry: { kind: "end_of_combat", combatId: "combat_77" } },
    ];

    const hostA = createHost(makeHostState({ isProvince: true, revealGrants: grantsA }), true);
    const hostB = createHost(makeHostState({ isProvince: true, revealGrants: grantsB }), true);

    const obsA = hostA.getObservedStateV2("insurgent");
    const obsB = hostB.getObservedStateV2("insurgent");
    const unitA = obsA.planets[0]!.environs[0]!.military[0]!;
    const unitB = obsB.planets[0]!.environs[0]!.military[0]!;

    assert.equal(unitA.kind, "revealed_unit");
    assert.equal(unitB.kind, "revealed_unit");
    assert.match(unitA.revealedThroughHyperjumpTransitId ?? "", /^vh_t_[0-9]+$/);
    assert.match(unitA.revealedThroughSearchScopeId ?? "", /^vh_t_[0-9]+$/);
    assert.match(unitA.revealedThroughCombatScopeId ?? "", /^vh_t_[0-9]+$/);
    // Paired-world noninterference: different raw global scope counters produce identical viewer aliases.
    assert.deepEqual(unitA, unitB);

    // Tier 1 omits all three Province temporary reveal scope fields.
    const tier1Entries = projectEnvironMilitary(
      makeBaseBoard({ isProvince: false }),
      "env_01",
      "insurgent",
      {
        isProvince: false,
        revealGrants: grantsA,
        unitTemplatesById: new Map(UNIT_TEMPLATES.map((t) => [t.id, t] as const)),
        currentTurn: 1,
      },
    );
    assert.equal(tier1Entries[0]?.kind, "revealed_unit");
    assert.equal("revealedThroughHyperjumpTransitId" in tier1Entries[0]!, false);
    assert.equal("revealedThroughSearchScopeId" in tier1Entries[0]!, false);
    assert.equal("revealedThroughCombatScopeId" in tier1Entries[0]!, false);
  });

  test("2. Owner-only pendingOffMapRoster and pendingOffMapEntryByRole are strictly filtered to viewerRole and omitted on Tier 1", () => {
    const stateA = makeHostState({
      isProvince: true,
      boardOverrides: {
        pendingOffMapRoster: {
          insurgent: { operativeIds: ["op_ins_1"], transportIds: ["trp_01"] },
          hegemony: { operativeIds: [], transportIds: [] },
        },
      },
      provinceOverrides: {
        pendingOffMapEntryByRole: {
          insurgent: { operativeIds: ["op_ins_1"], transportIds: ["trp_01"] },
        },
      },
    });
    const stateB = makeHostState({
      isProvince: true,
      boardOverrides: {
        pendingOffMapRoster: {
          insurgent: { operativeIds: ["op_ins_1", "op_ins_2"], transportIds: ["trp_01"] },
          hegemony: { operativeIds: [], transportIds: [] },
        },
      },
      provinceOverrides: {
        pendingOffMapEntryByRole: {
          insurgent: { operativeIds: ["op_ins_1", "op_ins_2"], transportIds: ["trp_01"] },
        },
      },
    });

    const hostA = createHost(stateA, true);
    const hostB = createHost(stateB, true);

    const insObs = hostA.getObservedStateV2("insurgent");
    assert.deepEqual(insObs.pendingOffMapRoster, {
      insurgent: { operativeIds: ["op_ins_1"], transportIds: ["trp_01"] },
    });
    assert.deepEqual(insObs.pendingOffMapEntryByRole, {
      insurgent: { operativeIds: ["op_ins_1"], transportIds: ["trp_01"] },
    });

    // Paired-world noninterference: Hegemony never observes Insurgent's off-map roster or pending entry.
    const hegObsA = hostA.getObservedStateV2("hegemony");
    const hegObsB = hostB.getObservedStateV2("hegemony");
    assert.equal(hegObsA.pendingOffMapRoster, undefined);
    assert.equal(hegObsA.pendingOffMapEntryByRole, undefined);
    assert.deepEqual(hegObsA, hegObsB);

    // Delta folding cleanly removes pendingOffMapRoster & pendingOffMapEntryByRole when cleared.
    const {
      pendingOffMapRoster: _omitRoster,
      pendingOffMapEntryByRole: _omitEntry,
      ...clearedBase
    } = insObs;
    const clearedObs: ObservedStateV2 = { ...clearedBase, obsSeq: 1 };
    const delta = createObservationDeltaEvent(insObs, clearedObs, 1);
    const folded = foldObservations(insObs, [delta]);
    assert.equal(folded.pendingOffMapRoster, undefined);
    assert.equal(folded.pendingOffMapEntryByRole, undefined);

    // Tier 1 omits both fields completely.
    const tier1Host = createHost(makeHostState({ isProvince: false }), false);
    assert.equal(tier1Host.getObservedStateV2("insurgent").pendingOffMapRoster, undefined);
    assert.equal(tier1Host.getObservedStateV2("insurgent").pendingOffMapEntryByRole, undefined);
  });

  test("3. Owner-only inoperativePossessionIds (catalog-ordinal sorted) and complete owner-only itemRespondOptOutsByRole", () => {
    const state = makeHostState({
      isProvince: true,
      boardOverrides: {
        possessions: {
          // Intentionally inserted in reverse catalog order (pos_gamma before pos_alpha).
          pos_gamma: { id: "pos_gamma", zone: "owned", ownerOperativeId: "op_ins_1", confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null, inoperative: true } as StarSystemBoardState["possessions"][string],
          pos_alpha: { id: "pos_alpha", zone: "owned", ownerOperativeId: "op_ins_1", confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null, inoperative: true } as StarSystemBoardState["possessions"][string],
          pos_beta: { id: "pos_beta", zone: "owned", ownerOperativeId: "op_heg_1", confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null, inoperative: true } as StarSystemBoardState["possessions"][string],
        },
        itemRespondOptOutsByRole: {
          insurgent: ["event:ev_1", "mission:hegemony_I", "combat:round_gt_1"],
          hegemony: ["combat:round_gt_1"],
        },
      },
    });
    const host = createHost(state, true);
    const insObs = host.getObservedStateV2("insurgent");
    const hegObs = host.getObservedStateV2("hegemony");

    // Sorted by catalog ordinal: pos_alpha (0) before pos_gamma (2), excluding opponent's pos_beta.
    assert.deepEqual(insObs.inoperativePossessionIds, ["pos_alpha", "pos_gamma"]);
    assert.deepEqual(hegObs.inoperativePossessionIds, ["pos_beta"]);

    // Complete owner-only opt-outs (strictly [viewerRole], never opponent key).
    assert.deepEqual(insObs.itemRespondOptOutsByRole, {
      insurgent: ["event:ev_1", "mission:hegemony_I", "combat:round_gt_1"],
    });
    assert.deepEqual(hegObs.itemRespondOptOutsByRole, {
      hegemony: ["combat:round_gt_1"],
    });
    assert.equal("hegemony" in (insObs.itemRespondOptOutsByRole ?? {}), false);
    assert.equal("insurgent" in (hegObs.itemRespondOptOutsByRole ?? {}), false);

    // Tier 1 omits both Province-only V2 fields.
    const tier1Host = createHost(makeHostState({ isProvince: false }), false);
    assert.equal(tier1Host.getObservedStateV2("insurgent").inoperativePossessionIds, undefined);
    assert.equal(tier1Host.getObservedStateV2("insurgent").itemRespondOptOutsByRole, undefined);
  });

  test("4. Continuations (search, operative_combat squad/confiscations, 4-stage missionSelection) and explicit null clearing", () => {
    const searchFrame: SearchFrame = {
      kind: "search",
      frameId: "search_5",
      searchingRole: "hegemony",
      targetEnvironId: "env_01",
      targetGroupId: "grp_1",
      remainingSearchTypes: ["operative"],
      chosenOrder: ["military"],
      detachedOperativeIds: [],
      revealedMilitaryGrantIds: ["grant_1"],
      consumedSearcherIds: [],
      returnStage: "post_combat",
    };
    const combatFrame: OperativeCombatFrame = {
      kind: "operative_combat",
      frameId: "opcombat_9",
      source: "squad",
      environId: "env_01",
      attackerRole: "hegemony",
      defenderRole: "insurgent",
      attackerIds: ["unit_1"],
      defenderIds: ["op_ins_1", "op_ins_2"],
      activeDefenderIds: ["op_ins_1"],
      inactiveDefenderIds: ["op_ins_2"],
      round: 2,
      weaponMode: "firefight",
      objective: "capture",
      posture: null,
      modifiers: {
        resolvedSquadProfile: { combat: 6, endurance: 4 },
        confiscatedByCaptive: { op_ins_1: ["pos_alpha"] },
      },
      rolls: null,
      pendingWoundAllocations: {},
      combatCaptiveIds: ["op_ins_1"],
      consecutiveNonProgressRounds: 1,
      frozenParticipantBonuses: [
        { side: "defender", participantId: "op_ins_1", attackStatDelta: 2, enduranceDelta: 1, groupStatDelta: 0, expiresAfterRound: 2 },
      ],
      returnStage: "posture",
    };

    const grants: RevealGrant[] = [
      { id: "grant_1", viewerRole: "insurgent", targetEntityId: "unit_1", expiry: { kind: "end_of_search", searchId: "search_5" } },
    ];

    const activeState = makeHostState({
      isProvince: true,
      revealGrants: grants,
      frameStack: [searchFrame, combatFrame],
      boardOverrides: {
        activeTurnPhase: "mission",
        possessions: {
          pos_alpha: { id: "pos_alpha", zone: "confiscated", ownerOperativeId: null, confiscatedByRole: "hegemony", usedThisPhaseCount: {}, declaredInContext: null },
        },
        ...({ completedMissionEnvironIds: ["env_02"], selectedMissionEnvironId: "env_01", missionAssignRetryCount: 1 } as Record<string, unknown>),
      },
      provinceOverrides: {
        resolvingMissionEnvironId: null,
        clock: {
          gameTurn: 1,
          strategicStage: "player_turn",
          playerTurnOrdinal: 1,
          turnSlot: 1,
          activeRole: "insurgent",
          phase: "active_missions",
          segment: "active_missions",
          interruptStack: [],
        },
      },
      activeDecisionWindow: {
        mode: "single",
        prompt: {
          promptId: "prompt_1",
          role: "insurgent",
          kind: "missions.assign",
          context: {
            environId: "env_01",
            planetId: "pln_01",
            eligibleEnvironIds: ["env_01"],
            eligibleOperativeIds: ["op_ins_1"],
            usableCampEnvironIds: [],
            eligibleMissionCodes: ["I", "P"],
            eligibleCampMissionCodes: [],
            excludedMissionCodes: [],
            possessionDeckNonEmpty: true,
          },
        },
      },
    });

    const host = createHost(activeState, true);
    const insObs = host.getObservedStateV2("insurgent");
    const hegObs = host.getObservedStateV2("hegemony");

    // Search continuation found beneath nested operative_combat frame, matching revealedThroughSearchScopeId 1:1.
    const revealedUnit = insObs.planets[0]!.environs[0]!.military[0]!;
    assert.equal(revealedUnit.kind, "revealed_unit");
    assert.ok(insObs.searchContinuation);
    assert.equal(insObs.searchContinuation.searchScopeId, revealedUnit.revealedThroughSearchScopeId);
    assert.match(insObs.searchContinuation.targetGroupId ?? "", /^vh_g_[0-9]+$/);

    // Operative combat continuation: squad omits attackerIds, carries resolvedSquadProfile,
    // consecutiveNonProgressRounds, frozenParticipantBonuses, viewer-authorized confiscatedByCaptive,
    // and strictly owner-only confiscatedOwnerMetadata!
    assert.ok(insObs.operativeCombatContinuation);
    assert.ok(hegObs.operativeCombatContinuation);
    assert.equal("attackerIds" in insObs.operativeCombatContinuation, false);
    assert.equal("attackerIds" in hegObs.operativeCombatContinuation, false);
    assert.deepEqual(insObs.operativeCombatContinuation.resolvedSquadProfile, { combat: 6, endurance: 4 });
    assert.equal(insObs.operativeCombatContinuation.consecutiveNonProgressRounds, 1);
    assert.equal(insObs.operativeCombatContinuation.frozenParticipantBonuses?.length, 1);
    assert.deepEqual(insObs.operativeCombatContinuation.confiscatedByCaptive, { op_ins_1: ["pos_alpha"] });
    assert.deepEqual(hegObs.operativeCombatContinuation.confiscatedByCaptive, { op_ins_1: ["pos_alpha"] });
    // Owner-only confiscatedOwnerMetadata present for Insurgent, omitted for Hegemony!
    assert.deepEqual(insObs.operativeCombatContinuation.confiscatedOwnerMetadata, {
      op_ins_1: { ownedPossessionIds: ["pos_alpha"], possessionCount: 1 },
    });
    assert.equal(hegObs.operativeCombatContinuation.confiscatedOwnerMetadata, undefined);

    // 4-stage missionSelectionContinuation: phasing owner sees assign_environ (no possessionDeckNonEmpty);
    // non-phasing opponent omits it completely!
    assert.ok(insObs.missionSelectionContinuation);
    assert.equal(insObs.missionSelectionContinuation.stage, "assign_environ");
    assert.equal(insObs.missionSelectionContinuation.selectedEnvironId, "env_01");
    assert.deepEqual(insObs.missionSelectionContinuation.completedEnvironIds, ["env_02"]);
    assert.equal(insObs.missionSelectionContinuation.assignRetryCount, 1);
    assert.equal("possessionDeckNonEmpty" in insObs.missionSelectionContinuation, false);
    assert.equal(hegObs.missionSelectionContinuation, undefined);

    // Explicit null on completion / Mission Phase exit and lossless delta folding.
    const exitedHost = createHost(makeHostState({ isProvince: true, frameStack: [] }), true);
    const exitedIns = exitedHost.getObservedStateV2("insurgent");
    assert.equal(exitedIns.searchContinuation, null);
    assert.equal(exitedIns.operativeCombatContinuation, null);
    assert.equal(exitedIns.missionSelectionContinuation, null);

    const exitDelta = createObservationDeltaEvent(insObs, { ...exitedIns, obsSeq: 1 }, 1);
    const folded = foldObservations(insObs, [exitDelta]);
    assert.equal(folded.searchContinuation, null);
    assert.equal(folded.operativeCombatContinuation, null);
    assert.equal(folded.missionSelectionContinuation, null);
  });

  test("5. Viewer-visible-only disclosedPossessionsByRole (event-only isolation, lifecycle transitions, <= 64 cap)", () => {
    const events: DomainEvent[] = [
      // Private to insurgent (must NOT appear in hegemony's disclosedPossessionsByRole!)
      { id: "evt_1", seq: 1, turn: 1, phase: "active_missions", kind: "possession.acquired", actorRole: "insurgent", visibility: "insurgent", payload: { possessionId: "pos_alpha", operativeId: "op_ins_1" } },
      // Public repairable breakdown -> inoperative: true
      { id: "evt_2", seq: 2, turn: 1, phase: "active_missions", kind: "possession.breakdown_roll", actorRole: "insurgent", visibility: "public", payload: { possessionId: "pos_gamma", operativeId: "op_ins_1", brokeDown: true } },
      // Public capture & confiscation -> confiscated
      { id: "evt_3", seq: 3, turn: 1, phase: "active_missions", kind: "operative.captured", actorRole: "hegemony", visibility: "public", payload: { operativeId: "op_ins_1", captorId: "op_heg_1", captorRole: "hegemony", confiscatedPossessionIds: ["pos_gamma"] } },
      // Public capture negation -> returns to held
      { id: "evt_4", seq: 4, turn: 1, phase: "active_missions", kind: "possession.capture_negated", actorRole: "hegemony", visibility: "public", payload: { operativeId: "op_ins_1", returnedPossessionIds: ["pos_gamma"] } },
      // Public single-use expended -> removed
      { id: "evt_5", seq: 5, turn: 1, phase: "active_missions", kind: "possession.expended", actorRole: "hegemony", visibility: "public", payload: { possessionId: "pos_beta", operativeId: "op_heg_1" } },
    ];

    const stateA = makeHostState({ isProvince: true, events });
    // Paired world: mutate hidden board.possessions directly WITHOUT adding any viewer-visible event!
    const stateB = makeHostState({
      isProvince: true,
      events,
      boardOverrides: {
        possessions: {
          pos_gamma: { id: "pos_gamma", zone: "deck", ownerOperativeId: null, confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null },
          pos_alpha: { id: "pos_alpha", zone: "removed", ownerOperativeId: null, confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null },
          pos_beta: { id: "pos_beta", zone: "owned", ownerOperativeId: "op_heg_1", confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null },
        },
      },
    });

    const hostA = createHost(stateA, true);
    const hostB = createHost(stateB, true);

    const hegA = hostA.getObservedStateV2("hegemony").disclosedPossessionsByRole;
    const hegB = hostB.getObservedStateV2("hegemony").disclosedPossessionsByRole;
    // Event-only isolation: hidden board.possessions mutations NEVER affect disclosedPossessionsByRole!
    assert.deepEqual(hegA, hegB);
    // Opponent's slot is always empty; hegemony did NOT see insurgent's private possession.acquired for pos_alpha!
    assert.deepEqual(hegA?.insurgent, []);
    assert.equal(hegA?.hegemony.some((e) => e.possessionId === "pos_alpha"), false);
    assert.deepEqual(hegA?.hegemony, [
      { possessionId: "pos_beta", disposition: "removed", lastKnownOwnerOrCaptorId: "op_heg_1", inoperative: false },
      { possessionId: "pos_gamma", disposition: "held", lastKnownOwnerOrCaptorId: "op_ins_1", inoperative: true },
    ]);

    // Deck-return removes entry cleanly & cap <= 64 is enforced.
    const capEvents = Array.from({ length: 70 }, (_, idx) => ({
      kind: "possession.acquired",
      data: { possessionId: `pos_${idx}`, operativeId: "op_ins_1" },
    }));
    const capped = reduceDisclosedPossessionsFromEvents([
      ...capEvents,
      { kind: "possession.returned_to_deck", data: { possessionId: "pos_69" } },
    ]);
    assert.ok(capped.length <= MAX_DISCLOSED_POSSESSIONS_PER_ROLE);
    assert.equal(capped.some((e) => e.possessionId === "pos_69"), false);
  });

  test("6. ObservedHqViewV2 mirrors nextFactSeq/immutableFacts/excludedPlanetIds for both roles and keeps inTransitDetail owner-only", () => {
    const inTransit = {
      originEnvironId: "env_02",
      originPlanetId: "pln_01",
      destinationEnvironId: "env_01",
      destinationPlanetId: "pln_01",
      pilotId: "op_ins_1",
      transportId: "trp_01",
      initiationTurn: 1,
      initiationPlayerTurnOrdinal: 1,
      departureDetected: false,
      previouslyRevealed: false,
      courierDamagedOnDeparture: false,
      courierAlreadyDetected: false,
      courierEvasion: 2,
      courierNav: 3,
      courierTransportOffense: 1,
      courierTransportShields: 2,
      attemptBreakOffOnDeparture: true,
      attemptBreakOffOnArrival: false,
    };

    const stateQuiet = makeHostState({ isProvince: true });
    const stateInTransit = makeHostState({
      isProvince: true,
      provinceOverrides: {
        hq: {
          mode: "relocatable_extension",
          locationEnvironId: "env_02",
          locationPlanetId: "pln_01",
          destroyed: false,
          hqRevealed: false,
          inTransit,
          cooldownRemainingPlayerTurns: 4,
          insurgentPrivateBalance: 5,
          excludedPlanetIds: ["pln_01"],
          hegemonyImmutableFacts: [
            { id: "fact_1", kind: "sweep_negative", turn: 1, playerTurnOrdinal: 1, planetId: "pln_01", environId: "env_01", text: "No base detected." },
          ],
          nextFactSeq: 2,
        },
      },
    });

    const hostQuiet = createHost(stateQuiet, true);
    const hostTransit = createHost(stateInTransit, true);

    const insHq = hostTransit.getObservedStateV2("insurgent").hq;
    const hegHqQuiet = hostQuiet.getObservedStateV2("hegemony").hq;
    const hegHqTransit = hostTransit.getObservedStateV2("hegemony").hq;

    assert.equal(insHq.mode, "relocatable_extension");
    assert.equal(insHq.role, "insurgent");
    assert.equal(insHq.nextFactSeq, 2);
    assert.deepEqual(insHq.excludedPlanetIds, ["pln_01"]);
    assert.equal(insHq.immutableFacts?.length, 1);
    assert.equal(insHq.inTransitDetail?.attemptBreakOffOnDeparture, true);
    assert.equal(insHq.inTransitDetail?.attemptBreakOffOnArrival, false);

    assert.equal(hegHqTransit.mode, "relocatable_extension");
    assert.equal(hegHqTransit.role, "hegemony");
    assert.equal(hegHqTransit.nextFactSeq, 2);
    assert.deepEqual(hegHqTransit.excludedPlanetIds, ["pln_01"]);
    assert.equal(hegHqTransit.immutableFacts.length, 1);
    assert.equal("inTransitDetail" in hegHqTransit, false);
    // Paired-world NI: silent HQ relocation & balance debit do not alter Hegemony's HQ or economy view.
    assert.deepEqual(hegHqQuiet, hegHqTransit);
    assert.deepEqual(
      hostQuiet.getObservedStateV2("hegemony").economy,
      hostTransit.getObservedStateV2("hegemony").economy,
    );
  });

  test("7. Concealed opposing purchase window freezes ALL opposing pool deltas (incl. militia), redacts hiddenStrength:true, and redacts Insurgent FP under relocatable_extension", () => {
    const preWindowUnit: UnitState = {
      id: "unit_1",
      templateId: "tpl_heg_line",
      role: "hegemony",
      environId: "env_01",
      status: "on_map",
      originEnvironId: "env_01",
      movedThisSegment: false,
      reactedThisSegment: false,
      revealed: false,
      creationOrdinal: 1,
    };
    const boughtMilitia: UnitState = {
      id: "unit_2",
      templateId: "tpl_heg_militia",
      role: "hegemony",
      environId: null,
      status: "off_map_reserve",
      originEnvironId: null,
      movedThisSegment: false,
      reactedThisSegment: false,
      revealed: false,
      creationOrdinal: 2,
    };

    // World A: Hegemony in concealed purchase window having bought 0 units (pool militia = 10).
    const stateWindowZero = makeHostState({
      isProvince: true,
      boardOverrides: { units: { unit_1: preWindowUnit } },
      provinceOverrides: {
        economy: {
          forcePointsByRole: { insurgent: 7, hegemony: 12 },
          poolRemainingByTemplate: { tpl_heg_militia: 10, tpl_heg_line: 6, tpl_ins_cell: 8 },
          pendingPurchases: [],
          dueReinforcements: [],
          deferredReinforcements: [],
        },
        clock: {
          gameTurn: 1,
          strategicStage: "reinforcements",
          playerTurnOrdinal: 1,
          turnSlot: 1,
          activeRole: "hegemony",
          phase: "reinforcements_and_fp",
          segment: "reinforcements_and_fp",
          interruptStack: [],
        },
      },
      activeDecisionWindow: {
        mode: "single",
        prompt: {
          promptId: "prompt_p1",
          role: "hegemony",
          kind: "province.purchaseUnits",
          context: { role: "hegemony", availableFp: 12, turn: 1 },
        },
      },
    });

    // World B: Hegemony in concealed purchase window having bought 1 militia (live pool militia = 9, pendingPurchases has unit_2).
    const stateWindowBought = makeHostState({
      isProvince: true,
      boardOverrides: { units: { unit_1: preWindowUnit, unit_2: boughtMilitia } },
      provinceOverrides: {
        economy: {
          forcePointsByRole: { insurgent: 7, hegemony: 11 },
          poolRemainingByTemplate: { tpl_heg_militia: 9, tpl_heg_line: 5, tpl_ins_cell: 8 },
          pendingPurchases: [{ id: "batch_1", role: "hegemony", source: "off_map_fp", unitIds: ["unit_2"] }],
          dueReinforcements: [],
          deferredReinforcements: [],
        },
        clock: {
          gameTurn: 1,
          strategicStage: "reinforcements",
          playerTurnOrdinal: 1,
          turnSlot: 1,
          activeRole: "hegemony",
          phase: "reinforcements_and_fp",
          segment: "reinforcements_and_fp",
          interruptStack: [],
        },
      },
      activeDecisionWindow: {
        mode: "single",
        prompt: {
          promptId: "prompt_p1",
          role: "hegemony",
          kind: "province.purchaseUnits",
          context: { role: "hegemony", availableFp: 11, turn: 1 },
        },
      },
    });

    const insA = createHost(stateWindowZero, true).getObservedStateV2("insurgent");
    const insB = createHost(stateWindowBought, true).getObservedStateV2("insurgent");

    // Concealed window freezes opposing hiddenStrength:false militia pool at 10 AND redacts hiddenStrength:true line pool!
    assert.equal(insA.economy?.poolRemainingByTemplate["tpl_heg_militia"], 10);
    assert.equal(insB.economy?.poolRemainingByTemplate["tpl_heg_militia"], 10);
    assert.equal("tpl_heg_line" in (insA.economy?.poolRemainingByTemplate ?? {}), false);
    assert.equal("tpl_heg_line" in (insB.economy?.poolRemainingByTemplate ?? {}), false);
    assert.deepEqual(insA.economy, insB.economy);

    // After window publication (pendingPurchases cleared, purchase prompt closed):
    // Insurgent sees updated militia pool (9) AND public Hegemony FP (11), while hiddenStrength:true line stays redacted!
    const statePublished = makeHostState({
      isProvince: true,
      boardOverrides: { units: { unit_1: preWindowUnit, unit_2: { ...boughtMilitia, status: "on_map", environId: "env_01" } } },
      provinceOverrides: {
        economy: {
          forcePointsByRole: { insurgent: 7, hegemony: 11 },
          poolRemainingByTemplate: { tpl_heg_militia: 9, tpl_heg_line: 5, tpl_ins_cell: 8 },
          pendingPurchases: [],
          dueReinforcements: [],
          deferredReinforcements: [],
        },
      },
    });
    const pubHost = createHost(statePublished, true);
    const insPub = pubHost.getObservedStateV2("insurgent");
    const hegPub = pubHost.getObservedStateV2("hegemony");

    assert.equal(insPub.economy?.poolRemainingByTemplate["tpl_heg_militia"], 9);
    assert.equal("tpl_heg_line" in (insPub.economy?.poolRemainingByTemplate ?? {}), false);
    assert.equal(insPub.economy?.forcePointsByRole.hegemony, 11);
    assert.equal(insPub.economy?.forcePointsByRole.insurgent, 7);

    // Under relocatable_extension, Hegemony sees own FP (11) and NEVER Insurgent FP!
    assert.equal(hegPub.economy?.forcePointsByRole.hegemony, 11);
    assert.equal("insurgent" in (hegPub.economy?.forcePointsByRole ?? {}), false);
    // Direct projectProvinceSlice also enforces the same FP redaction rule.
    const directHeg = projectProvinceSlice(statePublished.board!, "hegemony", {
      unitTemplatesById: new Map(UNIT_TEMPLATES.map((t) => [t.id, t] as const)),
    });
    const directIns = projectProvinceSlice(statePublished.board!, "insurgent", {
      unitTemplatesById: new Map(UNIT_TEMPLATES.map((t) => [t.id, t] as const)),
    });
    assert.deepEqual(directHeg?.economy.forcePointsByRole, { hegemony: 11 });
    assert.deepEqual(directIns?.economy.forcePointsByRole, { insurgent: 7, hegemony: 11 });
  });

  test("8. Province omits possessionDeckNonEmpty from missions.assign for BOTH roles and projectPromptContext strips it when isProvince === true", () => {
    // 8a. projectPromptContext strips possessionDeckNonEmpty on Province, preserves on Tier 1.
    const rawContext = {
      environId: "env_01",
      planetId: "pln_01",
      eligibleEnvironIds: ["env_01"],
      eligibleOperativeIds: ["op_ins_1"],
      usableCampEnvironIds: [],
      possessionDeckNonEmpty: true,
      eligibleMissionCodes: ["I", "P"],
      eligibleCampMissionCodes: [],
      excludedMissionCodes: [],
    };
    const provIns = projectPromptContext("missions.assign", rawContext, { isProvince: true, viewerRole: "insurgent" });
    const provHeg = projectPromptContext("missions.assign", rawContext, { isProvince: true, viewerRole: "hegemony" });
    const tier1Ins = projectPromptContext("missions.assign", rawContext, { isProvince: false, viewerRole: "insurgent" });

    assert.equal("possessionDeckNonEmpty" in provIns, false);
    assert.equal("possessionDeckNonEmpty" in provHeg, false);
    assert.deepEqual(provIns["eligibleMissionCodes"], ["I", "P"]);
    assert.equal(tier1Ins["possessionDeckNonEmpty"], true);

    // 8b. projectPrompts & LocalGameHost strip possessionDeckNonEmpty on Province for BOTH roles.
    for (const role of ["insurgent", "hegemony"] as const) {
      const state = makeHostState({
        isProvince: true,
        activeDecisionWindow: {
          mode: "single",
          prompt: {
            promptId: "prompt_m1",
            role,
            kind: "missions.assign",
            context: rawContext,
          },
        },
      });
      const projected = projectPrompts(state, role);
      assert.equal("possessionDeckNonEmpty" in (projected.visiblePrompts[0]?.context ?? {}), false);

      const host = createHost(state, true);
      const wireReq = host.getWireDecisionRequest(role);
      assert.ok(wireReq);
      assert.equal("possessionDeckNonEmpty" in wireReq.context, false);
    }

    // 8c. Phase driver (engine/rules/phases.ts) omits raw possessionDeckNonEmpty on Province for BOTH roles
    // while keeping it on Tier 1.
    const makeRuleContext = (isProvince: boolean): RuleContext => ({
      campaign: {
        campaignId: "cmp_w4_test",
        version: "1.0.0",
        galaxy: { systems: [{ id: "sys_01", name: "Alpha", planets: [{ id: "pln_01", name: "Alpha Prime", systemId: "sys_01", environs: [{ id: "env_01", planetId: "pln_01", name: "Core", environType: "urban", size: 3, coupRating: 2, hidingCapacity: 2, searchModifier: 0, actionSection: "urban" }] }] }] },
        characters: {
          characters: [
            { id: "op_ins_1", name: "Ins", role: "insurgent", combat: 3, endurance: 4, intelligence: 3, diplomacy: 2, navigation: 2, leadership: 1, hiding: 3, evasion: 2 },
            { id: "op_heg_1", name: "Heg", role: "hegemony", combat: 3, endurance: 4, intelligence: 3, diplomacy: 2, navigation: 2, leadership: 1, hiding: 2, evasion: 2 },
          ],
        },
        units: { units: [...UNIT_TEMPLATES] },
        possessions: { possessions: [], transports: [] },
        missions: [
          { id: "mis_i", code: "I", name: "Intel", allowedForCamp: true, allowedRoles: ["insurgent", "hegemony"], minLetters: 1, maxLetters: 2, locationScope: "environ", prerequisites: [], bonusDrawsFormula: "intelligence" },
        ],
        actionDeck: { cards: [] },
        scenarios: [],
      },
      ruleset: { config: isProvince ? PROVINCE_RULESET : TIER1_RULESET },
      catalog: makeCatalog(isProvince ? PROVINCE_RULESET : TIER1_RULESET),
    } as unknown as RuleContext);

    for (const role of ["insurgent", "hegemony"] as const) {
      const provState = makeHostState({
        isProvince: true,
        boardOverrides: {
          activeTurnPhase: "mission",
          possessions: {
            pos_alpha: { id: "pos_alpha", zone: "deck", ownerOperativeId: null, confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null },
          },
          operatives: {
            [role === "insurgent" ? "op_ins_1" : "op_heg_1"]: {
              id: role === "insurgent" ? "op_ins_1" : "op_heg_1",
              role,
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
        },
        provinceOverrides: {
          clock: {
            gameTurn: 1,
            strategicStage: "player_turn",
            playerTurnOrdinal: 1,
            turnSlot: 1,
            activeRole: role,
            phase: "active_missions",
            segment: "active_missions",
            interruptStack: [],
          },
        },
      });
      const driver = createStarSystemPhaseDriver();
      const res = driver.advance({ ...provState, activeTurnRole: role }, { context: makeRuleContext(true) } as never);
      assert.equal(res.step.kind, "await");
      if (res.step.kind === "await" && res.step.decision.mode === "single") {
        assert.equal(res.step.decision.prompt.kind, "missions.assign");
        assert.equal("possessionDeckNonEmpty" in res.step.decision.prompt.context, false);
      }
    }

    // Tier 1 still emits possessionDeckNonEmpty on missions.assign.
    const tier1State = makeHostState({
      isProvince: false,
      boardOverrides: {
        activeTurnPhase: "mission",
        possessions: {
          pos_alpha: { id: "pos_alpha", zone: "deck", ownerOperativeId: null, confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null },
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
        },
      },
    });
    const tier1Driver = createStarSystemPhaseDriver();
    const tier1Res = tier1Driver.advance({ ...tier1State, activeTurnRole: "insurgent" }, { context: makeRuleContext(false) } as never);
    assert.equal(tier1Res.step.kind, "await");
    if (tier1Res.step.kind === "await" && tier1Res.step.decision.mode === "single") {
      assert.equal(tier1Res.step.decision.prompt.kind, "missions.assign");
      assert.equal(tier1Res.step.decision.prompt.context["possessionDeckNonEmpty"], true);
    }
  });
});
