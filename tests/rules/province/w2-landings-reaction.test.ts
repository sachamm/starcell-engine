import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CampaignPack, UnitTemplateDef } from "../../../engine/core/campaign.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG, type ResolvedRuleset } from "../../../engine/core/config.js";
import type { ProvinceLandingBlockadeFrame, ReactionFrame } from "../../../engine/core/frames.js";
import { createRngV2 } from "../../../engine/core/rng-v2.js";
import type { GameState, OperativeState, StarSystemBoardState, TransportState, UnitState } from "../../../engine/core/state.js";
import type { HandlerServices, ModifierRegistry } from "../../../engine/rules/contracts.js";
import {
  resolveCauseReassignmentHost,
  resolveLoadTransportCause4Reassignment,
  resolvePostBlockadeAttachmentDisposition,
  resolveTransportLandingDisposition,
  unitCanDescendFromOrbitToSurface,
  validateAttachmentPartition,
  type PartitionAttachment,
  type PartitionUnit,
} from "../../../engine/rules/legal/boarding.js";
import { reactionFrameHandler } from "../../../engine/rules/movement/reaction.js";
import { handleProvinceLandingBlockadeFrame } from "../../../engine/rules/province/landings.js";

const EMPTY_MODIFIERS: ModifierRegistry = {
  forHook: () => [],
  all: [],
};

function makeTemplate(overrides: Partial<UnitTemplateDef> = {}): UnitTemplateDef {
  return {
    id: "tpl_mobile",
    name: "Mobile Assault",
    role: "insurgent",
    category: "insurgent_mobile",
    environCombat: 3,
    spaceCombat: 3,
    forcePointCost: 2,
    mobile: true,
    spaceCapable: true,
    hiddenStrength: false,
    availableTiers: ["province"],
    unitClass: "detachment",
    ...overrides,
  };
}

function makeSyntheticCampaign(): CampaignPack {
  const units: UnitTemplateDef[] = [
    makeTemplate({ id: "tpl_ins_mob", role: "insurgent", environCombat: 3, spaceCombat: 3, mobile: true, spaceCapable: true, unitClass: "detachment" }),
    makeTemplate({ id: "tpl_ins_orb_only", role: "insurgent", environCombat: 0, spaceCombat: 4, mobile: true, spaceCapable: true, unitClass: "space" }),
    makeTemplate({ id: "tpl_ins_militia", role: "insurgent", environCombat: 1, spaceCombat: 0, mobile: false, spaceCapable: false, unitClass: "garrison" }),
    makeTemplate({ id: "tpl_heg_mob", role: "hegemony", environCombat: 3, spaceCombat: 4, mobile: true, spaceCapable: true, unitClass: "ground" }),
    makeTemplate({ id: "tpl_heg_ambush", role: "hegemony", environCombat: 1, spaceCombat: 1, mobile: true, spaceCapable: true, unitClass: "specialist_ambush" }),
  ];
  return {
    manifest: { id: "synthetic_w2", name: "Synthetic W2", version: "0.2.0", schemaVersion: "0.2.0", supportedTiers: ["province"] } as unknown as CampaignPack["manifest"],
    factions: { factions: [] } as unknown as CampaignPack["factions"],
    galaxy: {
      systems: [
        {
          id: "sys_01",
          name: "System 01",
          spaceRoutes: [],
          planets: [
            {
              id: "pln_01",
              name: "Planet 01",
              earlyStart: 0,
              lateStart: 0,
              defaultPdbLevel: 1,
              environs: [
                { id: "env_a", name: "Environ A", environType: "urban", size: 4, resourceRating: 1, searchModifier: 0 } as never,
                { id: "env_b", name: "Environ B", environType: "wild", size: 4, resourceRating: 1, searchModifier: 0 } as never,
              ],
            },
          ],
        },
      ],
    } as unknown as CampaignPack["galaxy"],
    units,
    characters: [
      { id: "op_lead", name: "Leader", role: "insurgent", combat: 2, endurance: 3, intelligence: 2, leadership: 2, diplomacy: 1, navigation: 2, hiding: 2 } as never,
      { id: "op_no_lead", name: "Scout", role: "insurgent", combat: 1, endurance: 2, intelligence: 2, leadership: 0, diplomacy: 1, navigation: 1, hiding: 2 } as never,
      { id: "op_pass", name: "Passenger", role: "insurgent", combat: 1, endurance: 2, intelligence: 2, leadership: 0, diplomacy: 1, navigation: 0, hiding: 2 } as never,
      { id: "op_heg_lead", name: "Heg Leader", role: "hegemony", combat: 2, endurance: 3, intelligence: 2, leadership: 2, diplomacy: 1, navigation: 2, hiding: 2 } as never,
      { id: "op_heg_pass", name: "Heg Pass", role: "hegemony", combat: 1, endurance: 2, intelligence: 2, leadership: 0, diplomacy: 1, navigation: 0, hiding: 2 } as never,
      { id: "op_prisoner", name: "Prisoner", role: "hegemony", combat: 1, endurance: 2, intelligence: 1, leadership: 0, diplomacy: 1, navigation: 0, hiding: 1 } as never,
    ],
    possessions: {
      possessions: [],
      transports: [
        { id: "trp_shuttle", name: "Shuttle", role: "insurgent", maneuver: 1, shields: 1, offense: 0, passengers: 3, ignorePilotNavCap: false } as never,
        { id: "trp_ghost", name: "Ghost Skiff", role: "insurgent", maneuver: 3, shields: 1, offense: 1, passengers: 2, ignorePilotNavCap: false } as never,
        { id: "trp_heg_shuttle", name: "Heg Shuttle", role: "hegemony", maneuver: 1, shields: 1, offense: 0, passengers: 2, ignorePilotNavCap: false } as never,
      ],
    } as unknown as CampaignPack["possessions"],
    missions: [] as CampaignPack["missions"],
    scenarios: [] as CampaignPack["scenarios"],
  } as unknown as CampaignPack;
}

function makeServices(overrides: Partial<ResolvedRuleset["config"]> = {}): HandlerServices {
  const config = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tier: "province" as const,
    corrections: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections,
      orbitalLandingBlocking: true,
      orbitalReactionBlockingAndRaking: true,
      ...(overrides.corrections ?? {}),
    },
    variantFlags: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
      ...(overrides.variantFlags ?? {}),
    },
    ...(overrides.tableOverrides ? { tableOverrides: overrides.tableOverrides } : {}),
  };
  return {
    context: {
      campaign: makeSyntheticCampaign(),
      ruleset: {
        config,
        capabilities: {
          spaceMovement: true,
          spaceCombat: true,
          forcePointEconomy: true,
          secretBaseRelocation: false,
          provincialEvents: true,
          galacticAtrocity: false,
        },
        fingerprint: "synthetic_w2_fp",
      },
    },
    profiles: {},
    modifiers: EMPTY_MODIFIERS,
  };
}

function makeBaseProvinceState(boardOverrides: Partial<StarSystemBoardState> = {}): GameState {
  const board: StarSystemBoardState = {
    activeTurnPhase: "surface_movement_and_landings",
    province: {
      clock: {
        gameTurn: 1,
        strategicStage: "player_turn",
        playerTurnOrdinal: 1,
        turnSlot: 1,
        activeRole: "insurgent",
        phase: "surface_movement_and_landings",
        segment: "surface_movement_and_landings",
        interruptStack: [],
      },
    },
    turnLimit: 10,
    planets: {
      pln_01: {
        id: "pln_01",
        controlState: "hegemony_controlled",
        loyalty: 0,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environIds: ["env_a", "env_b"],
      },
    },
    environs: {
      env_a: {
        id: "env_a",
        planetId: "pln_01",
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
      env_b: {
        id: "env_b",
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
    units: {},
    operatives: {},
    possessions: {},
    transports: {},
    missionGroups: {},
    intelObjective: { insurgent: false, hegemony: false },
    startingOperativeCountByRole: { insurgent: 2, hegemony: 2 },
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
    ...boardOverrides,
  };
  return {
    campaignId: "synthetic_w2",
    scenarioId: "scn_w2",
    revision: 1,
    turn: 1,
    phase: "surface_movement_and_landings",
    rng: createRngV2("0".repeat(64)),
    pendingDecisions: [],
    secretBase: { locationId: null, revealed: false },
    actionLog: [],
    activeTurnRole: "insurgent",
    events: [],
    board,
  };
}

function makeUnit(id: string, overrides: Partial<UnitState> = {}): UnitState {
  return {
    id,
    templateId: "tpl_ins_mob",
    role: "insurgent",
    environId: null,
    planetId: "pln_01",
    orbitalStackKind: "unintercepted",
    status: "in_orbit",
    originEnvironId: null,
    movedThisSegment: false,
    reactedThisSegment: false,
    revealed: true,
    creationOrdinal: 1,
    ...overrides,
  };
}

function makeOp(id: string, overrides: Partial<OperativeState> = {}): OperativeState {
  return {
    id,
    role: "insurgent",
    environId: null,
    planetId: "pln_01",
    orbitalStackKind: "unintercepted",
    lane: "military_stack",
    wounds: 0,
    detected: false,
    actedThisTurn: false,
    disabledThisPhase: false,
    movedThisSegment: false,
    guardedById: null,
    transportId: null,
    currentMilitaryUnitId: null,
    activeModifiers: [],
    ...overrides,
  };
}

function makeTransport(id: string, overrides: Partial<TransportState> = {}): TransportState {
  return {
    id,
    role: "insurgent",
    zone: "in_orbit",
    environId: null,
    planetId: "pln_01",
    orbitalStackKind: "unintercepted",
    ownerOperativeId: "op_lead",
    damaged: false,
    nonRepairable: false,
    movedThisSegment: false,
    currentMilitaryUnitId: null,
    ...overrides,
  };
}

describe("validateAttachmentPartition (A1..A10, A5a/b, A8b..f, A9b, Causes 1-4)", () => {
  const ordA: PartitionUnit = {
    id: "u_a", role: "insurgent", status: "in_orbit", orbitalStackKind: "unintercepted",
    mobile: true, spaceCapable: true, spaceCombat: 3, environCombat: 3, unitClass: "detachment", creationOrdinal: 3,
  };
  const ordB: PartitionUnit = {
    id: "u_b", role: "insurgent", status: "in_orbit", orbitalStackKind: "unintercepted",
    mobile: true, spaceCapable: true, spaceCombat: 3, environCombat: 3, unitClass: "detachment", creationOrdinal: 1,
  };
  const ordC: PartitionUnit = {
    id: "u_c", role: "insurgent", status: "in_orbit", orbitalStackKind: "unintercepted",
    mobile: true, spaceCapable: true, spaceCombat: 3, environCombat: 3, unitClass: "detachment", creationOrdinal: 2,
  };
  const spec1: PartitionUnit = {
    id: "u_spec", role: "insurgent", status: "in_orbit", orbitalStackKind: "unintercepted",
    mobile: true, spaceCapable: true, spaceCombat: 1, environCombat: 1, unitClass: "specialist_ambush", creationOrdinal: 4,
  };
  const orbOnly: PartitionUnit = {
    id: "u_orb_only", role: "insurgent", status: "in_orbit", orbitalStackKind: "unintercepted",
    mobile: true, spaceCapable: true, spaceCombat: 4, environCombat: 0, unitClass: "space", creationOrdinal: 5,
  };

  it("A1 & A2: rejects all-specialist escorts, accepts mixed stacks, and rejects empty/specialist-only orbital remainders", () => {
    const op: PartitionAttachment = {
      id: "op_1", kind: "operative", role: "insurgent", currentMilitaryUnitId: "u_a",
      startOfTurnMilitaryUnitIds: ["u_a", "u_b"], leadership: 2,
    };
    const allSpecRes = validateAttachmentPartition({
      originKind: "orbit", movementDomain: "space", destinationKind: "environ", isReaction: false,
      originUnits: [ordA, spec1], departingUnitIds: ["u_spec"], allOriginAttachments: [op],
      accompanyingOperativeIds: ["op_1"],
    });
    assert.equal(allSpecRes.ok, false);
    if (!allSpecRes.ok) assert.equal(allSpecRes.code, "NO_ELIGIBLE_DEPARTING_HOST");

    const mixedRes = validateAttachmentPartition({
      originKind: "orbit", movementDomain: "space", destinationKind: "environ", isReaction: false,
      originUnits: [ordA, spec1], departingUnitIds: ["u_a", "u_spec"], allOriginAttachments: [op],
      accompanyingOperativeIds: ["op_1"],
    });
    assert.equal(mixedRes.ok, true);

    const emptyRemRes = validateAttachmentPartition({
      originKind: "orbit", movementDomain: "space", destinationKind: "environ", isReaction: false,
      originUnits: [ordA], departingUnitIds: ["u_a"], allOriginAttachments: [op],
      accompanyingOperativeIds: [],
    });
    assert.equal(emptyRemRes.ok, false);
    if (!emptyRemRes.ok) assert.equal(emptyRemRes.code, "ORBITAL_REMAINDER_EMPTY");

    const specRemRes = validateAttachmentPartition({
      originKind: "orbit", movementDomain: "space", destinationKind: "environ", isReaction: false,
      originUnits: [ordA, spec1], departingUnitIds: ["u_a"], allOriginAttachments: [op],
      accompanyingOperativeIds: [],
    });
    assert.equal(specRemRes.ok, false);
    if (!specRemRes.ok) assert.equal(specRemRes.code, "ORBITAL_REMAINDER_SPECIALIST_ONLY");
  });

  it("A3, A5a & A5b: surface departure splits accompaniment candidates from remainder scope and leaves bystanders untouched", () => {
    const surfMob: PartitionUnit = {
      id: "s_mob", role: "insurgent", status: "on_map", mobile: true, spaceCombat: 0, environCombat: 2, unitClass: "detachment", creationOrdinal: 1,
    };
    const surfMil: PartitionUnit = {
      id: "s_mil", role: "insurgent", status: "on_map", mobile: false, spaceCombat: 0, environCombat: 1, unitClass: "garrison", creationOrdinal: 2,
    };
    const missionLeader: PartitionAttachment = {
      id: "op_mlead", kind: "operative", role: "insurgent", lane: "mission_stack", currentMilitaryUnitId: null, leadership: 2,
    };
    const bystanderOp: PartitionAttachment = {
      id: "op_bystander", kind: "operative", role: "insurgent", lane: "mission_stack", currentMilitaryUnitId: null, leadership: 0,
    };
    const unlinkedTransport: PartitionAttachment = {
      id: "trp_unlinked", kind: "transport", role: "insurgent", zone: "on_map", currentMilitaryUnitId: null,
    };
    const linkedRemainderOp: PartitionAttachment = {
      id: "op_linked", kind: "operative", role: "insurgent", lane: "military_stack", currentMilitaryUnitId: "s_mob", leadership: 1,
    };

    // With canopy militia remaining -> linkedRemainderOp reattaches to s_mil, bystanders untouched
    const resWithMilitia = validateAttachmentPartition({
      originKind: "environ", movementDomain: "surface", destinationKind: "environ", isReaction: true,
      originUnits: [surfMob, surfMil], departingUnitIds: ["s_mob"],
      allOriginAttachments: [missionLeader, bystanderOp, unlinkedTransport, linkedRemainderOp],
      accompanyingOperativeIds: ["op_mlead"], attachedLeaderId: "op_mlead",
    });
    assert.equal(resWithMilitia.ok, true);
    if (resWithMilitia.ok) {
      assert.deepEqual(resWithMilitia.untouchedAttachmentIds, ["op_bystander", "trp_unlinked"]);
      assert.equal(resWithMilitia.remainingHostAssignments[0]?.hostUnitId, "s_mil");
      assert.equal(resWithMilitia.remainingHostAssignments[0]?.demoted, false);
    }

    // With 0 units remaining -> linkedRemainderOp cleanly demotes to mission_stack
    const resEmptyRem = validateAttachmentPartition({
      originKind: "environ", movementDomain: "surface", destinationKind: "environ", isReaction: true,
      originUnits: [surfMob], departingUnitIds: ["s_mob"],
      allOriginAttachments: [missionLeader, bystanderOp, unlinkedTransport, linkedRemainderOp],
      accompanyingOperativeIds: ["op_mlead"], attachedLeaderId: "op_mlead",
    });
    assert.equal(resEmptyRem.ok, true);
    if (resEmptyRem.ok) {
      assert.deepEqual(resEmptyRem.untouchedAttachmentIds, ["op_bystander", "trp_unlinked"]);
      assert.equal(resEmptyRem.remainingHostAssignments[0]?.hostUnitId, null);
      assert.equal(resEmptyRem.remainingHostAssignments[0]?.demoted, true);
      assert.equal(resEmptyRem.remainingHostAssignments[0]?.nextLane, "mission_stack");
    }
  });

  it("A4: isReaction enforces 1 unit + <= 1 attached leader (leadership >= 1) + 0 escortTransportIds", () => {
    const lead: PartitionAttachment = {
      id: "op_lead", kind: "operative", role: "insurgent", currentMilitaryUnitId: "u_a",
      startOfTurnMilitaryUnitIds: ["u_a"], leadership: 1,
    };
    const noLead: PartitionAttachment = {
      id: "op_nolead", kind: "operative", role: "insurgent", currentMilitaryUnitId: "u_a",
      startOfTurnMilitaryUnitIds: ["u_a"], leadership: 0,
    };
    const trp: PartitionAttachment = {
      id: "trp_1", kind: "transport", role: "insurgent", currentMilitaryUnitId: "u_a",
      startOfTurnMilitaryUnitIds: ["u_a"],
    };

    assert.equal(
      validateAttachmentPartition({
        originKind: "orbit", movementDomain: "space", destinationKind: "environ", isReaction: true,
        originUnits: [ordA, ordB], departingUnitIds: ["u_a", "u_b"], allOriginAttachments: [lead],
        accompanyingOperativeIds: ["op_lead"], attachedLeaderId: "op_lead",
      }).ok,
      false,
    );
    assert.equal(
      validateAttachmentPartition({
        originKind: "orbit", movementDomain: "space", destinationKind: "environ", isReaction: true,
        originUnits: [ordA], departingUnitIds: ["u_a"], allOriginAttachments: [trp],
        escortTransportIds: ["trp_1"],
      }).ok,
      false,
    );
    assert.equal(
      validateAttachmentPartition({
        originKind: "orbit", movementDomain: "space", destinationKind: "environ", isReaction: true,
        originUnits: [ordA], departingUnitIds: ["u_a"], allOriginAttachments: [noLead],
        accompanyingOperativeIds: ["op_nolead"], attachedLeaderId: "op_nolead",
      }).ok,
      false,
    );
  });

  it("A6: damaged && nonRepairable returns atomically to deck while undamaged nonRepairable lands on_map", () => {
    const dmgNonRep = resolveTransportLandingDisposition(
      { id: "trp_ghost", damaged: true, nonRepairable: true, ownerOperativeId: "op_lead" },
      "environ",
    );
    assert.equal(dmgNonRep.disposition, "return_to_deck");
    assert.equal(dmgNonRep.zone, "deck");
    assert.equal(dmgNonRep.damaged, false);
    assert.equal(dmgNonRep.pendingNonRepairableReturnAtCheckpoint, false);
    assert.equal(dmgNonRep.clearOwnerOperativeId, true);
    assert.equal(dmgNonRep.clearOwnerTransportIdForOperativeId, "op_lead");
    assert.equal(dmgNonRep.emitReturnEvent, true);

    const undmgNonRep = resolveTransportLandingDisposition(
      { id: "trp_ghost", damaged: false, nonRepairable: true, ownerOperativeId: "op_lead" },
      "environ",
    );
    assert.equal(undmgNonRep.disposition, "land_on_map");
    assert.equal(undmgNonRep.zone, "on_map");
    assert.equal(undmgNonRep.clearOwnerOperativeId, false);
    assert.equal(undmgNonRep.emitReturnEvent, false);
  });

  it("A8d (Causes 1-4): 3-host A=3, B=1, C=2 conflict fixture distinguishes Cause 1, Cause 3, and Cause 4", () => {
    const startOfTurn = ["u_a", "u_c"];
    // Cause 1: departing B alone rejects ERR-04 (unified across ops, sovereigns, transports)
    const c1 = resolveCauseReassignmentHost(1, [ordB], "u_a", startOfTurn);
    assert.equal(c1.ok, false);
    if (!c1.ok) assert.equal(c1.code, "ERR04_NOT_STACKED_AT_TURN_START");

    // Cause 3: prior A blocked, landedHosts = [B (ord=1), C (ord=2)] -> picks C (in startOfTurn)!
    const c3 = resolveCauseReassignmentHost(3, [ordB, ordC], "u_a", startOfTurn);
    assert.equal(c3.ok, true);
    if (c3.ok) assert.equal(c3.hostId, "u_c");

    // Cause 4: ignores startOfTurn -> picks B (lowest creationOrdinal = 1)!
    const c4 = resolveCauseReassignmentHost(4, [ordB, ordC], "u_a", startOfTurn);
    assert.equal(c4.ok, true);
    if (c4.ok) assert.equal(c4.hostId, "u_b");

    // Post-blockade disposition mirrors Cause 3 on partial blockade
    const att: PartitionAttachment = {
      id: "op_1", kind: "operative", role: "insurgent", currentMilitaryUnitId: "u_a",
      startOfTurnMilitaryUnitIds: startOfTurn,
    };
    const post = resolvePostBlockadeAttachmentDisposition({
      landedUnits: [ordB, ordC],
      blockedUnits: [ordA],
      accompanyingAttachments: [att],
    });
    assert.equal(post.outcome, "landed");
    assert.equal(post.assignments[0]?.hostUnitId, "u_c");
  });

  it("A9, A9b & A10: excludes orbital-only units from surface descent and runs Cause 4 on space.loadTransport", () => {
    assert.equal(unitCanDescendFromOrbitToSurface(orbOnly, orbOnly), false);
    assert.equal(unitCanDescendFromOrbitToSurface(ordA, ordA), true);
    assert.equal(unitCanDescendFromOrbitToSurface(spec1, spec1), true);

    const orbOnlyLanding = validateAttachmentPartition({
      originKind: "orbit", movementDomain: "space", destinationKind: "environ", isReaction: false,
      originUnits: [orbOnly], departingUnitIds: ["u_orb_only"], allOriginAttachments: [],
    });
    assert.equal(orbOnlyLanding.ok, false);
    if (!orbOnlyLanding.ok) assert.equal(orbOnlyLanding.code, "UNIT_CANNOT_DESCEND_TO_SURFACE");

    // A10: loading linked non-mobile surface host reassigns to remaining surface host or demotes
    const host1: PartitionUnit = { id: "g1", role: "insurgent", status: "on_map", mobile: false, spaceCombat: 0, environCombat: 1, creationOrdinal: 1 };
    const host2: PartitionUnit = { id: "g2", role: "insurgent", status: "on_map", mobile: false, spaceCombat: 0, environCombat: 1, creationOrdinal: 2 };
    const linked: PartitionAttachment = { id: "op_1", kind: "operative", role: "insurgent", lane: "military_stack", currentMilitaryUnitId: "g1" };
    const reassigned = resolveLoadTransportCause4Reassignment([host1, host2], "g1", [linked]);
    assert.equal(reassigned[0]?.hostUnitId, "g2");
    assert.equal(reassigned[0]?.demoted, false);

    const demoted = resolveLoadTransportCause4Reassignment([host1], "g1", [linked]);
    assert.equal(demoted[0]?.hostUnitId, null);
    assert.equal(demoted[0]?.demoted, true);
    assert.equal(demoted[0]?.nextLane, "mission_stack");
  });
});

describe("Live Frame #9 (`province_landing_blockade`) — Branch A/B, Blockade, Raking, Unload & Deck Return", () => {
  it("Branch A: concealed blockers, VAR-EO-06, raking fire via combat RNG, and damaged nonRepairable deck return", () => {
    const state = makeBaseProvinceState({
      units: {
        u_ins_1: makeUnit("u_ins_1", { creationOrdinal: 1 }),
        u_ins_2: makeUnit("u_ins_2", { creationOrdinal: 2 }),
        // Opposing orbital blockers: 1 ordinary unintercepted + 1 specialist_ambush (excluded from availableBlockers) + 1 loaded_cargo (excluded from both)
        u_heg_blk: makeUnit("u_heg_blk", { role: "hegemony", templateId: "tpl_heg_mob", orbitalStackKind: "unintercepted" }),
        u_heg_amb: makeUnit("u_heg_amb", { role: "hegemony", templateId: "tpl_heg_ambush", orbitalStackKind: "unintercepted" }),
        u_heg_cargo: makeUnit("u_heg_cargo", { role: "hegemony", templateId: "tpl_ins_militia", status: "loaded_cargo", carrierUnitId: "u_heg_blk" }),
      },
      operatives: {
        op_lead: makeOp("op_lead", { currentMilitaryUnitId: "u_ins_1", transportId: "trp_ghost" }),
      },
      transports: {
        trp_ghost: makeTransport("trp_ghost", { damaged: true, nonRepairable: true, currentMilitaryUnitId: "u_ins_1", ownerOperativeId: "op_lead" }),
      },
      startOfTurnMilitaryUnitIdsByActor: {
        op_lead: ["u_ins_1", "u_ins_2"],
        trp_ghost: ["u_ins_1", "u_ins_2"],
      },
    });
    const services = makeServices();
    const frame: ProvinceLandingBlockadeFrame = { kind: "province_landing_blockade", frameId: "f_land_1" };

    // Enter -> prompts landing.surfaceMove
    const s0 = handleProvinceLandingBlockadeFrame(state, frame, services, { kind: "enter" });
    assert.equal(s0.step.kind, "await");

    // Submit Branch A landing -> prompts landing.blockadeSelect (2 opposing in_orbit candidates: u_heg_blk + u_heg_amb; cargo excluded!)
    const s1 = handleProvinceLandingBlockadeFrame(s0.state, (s0.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
      kind: "action",
      role: "insurgent",
      action: {
        kind: "landing.surfaceMove",
        payload: {
          planetId: "pln_01",
          origin: { kind: "orbit", planetId: "pln_01" },
          targetEnvironId: "env_a",
          landingUnitIds: ["u_ins_1", "u_ins_2"],
          accompanyingOperativeIds: ["op_lead"],
          escortTransportIds: ["trp_ghost"],
        },
      },
    });
    assert.equal(s1.step.kind, "await");
    if (s1.step.kind === "await" && s1.step.decision.mode === "single") {
      assert.equal(s1.step.decision.prompt.kind, "landing.blockadeSelect");
      assert.equal(s1.step.decision.prompt.context["publicEnemyBlockCandidateCount"], 2);
    }

    // Submit landingPriorityOrder -> only 1 unit blocked (specialist_ambush does NOT block!), prompts space.rakeFire (NOT base.fire!)
    const s2 = handleProvinceLandingBlockadeFrame(s1.state, (s1.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
      kind: "action",
      role: "insurgent",
      action: {
        kind: "landing.blockadeSelect",
        payload: { planetId: "pln_01", landingPriorityOrder: ["u_ins_1", "u_ins_2"] },
      },
    });
    assert.equal(s2.step.kind, "await");
    if (s2.step.kind === "await" && s2.step.decision.mode === "single") {
      assert.equal(s2.step.decision.prompt.kind, "space.rakeFire");
      assert.equal(s2.step.decision.prompt.role, "hegemony");
    }

    // Hegemony declines raking fire -> u_ins_1 lands, u_ins_2 stays in orbit, trp_ghost returns atomically to deck!
    const s3 = handleProvinceLandingBlockadeFrame(s2.state, (s2.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
      kind: "action",
      role: "hegemony",
      action: { kind: "space.rakeFire", payload: { fire: false } },
    });
    assert.equal(s3.step.kind, "await");
    const b3 = s3.state.board!;
    assert.equal(b3.units["u_ins_1"]?.status, "on_map");
    assert.equal(b3.units["u_ins_1"]?.environId, "env_a");
    assert.equal(b3.units["u_ins_2"]?.status, "in_orbit");
    assert.equal(b3.operatives["op_lead"]?.environId, "env_a");
    assert.equal(b3.operatives["op_lead"]?.transportId, null);
    assert.equal(b3.transports["trp_ghost"]?.zone, "deck");
    assert.equal(b3.transports["trp_ghost"]?.damaged, false);
    assert.equal(b3.transports["trp_ghost"]?.ownerOperativeId, null);
    assert.ok(s3.state.events?.some((e) => e.kind === "transport.non_repairable_returned_to_deck"));
  });

  it("Branch A: fires raking fire on combat RNG stream and excludes orbital-only units", () => {
    const state = makeBaseProvinceState({
      units: {
        u_ins_1: makeUnit("u_ins_1"),
        u_orb_only: makeUnit("u_orb_only", { templateId: "tpl_ins_orb_only" }),
      },
    });
    const services = makeServices();
    const frame: ProvinceLandingBlockadeFrame = { kind: "province_landing_blockade", frameId: "f_land_2" };
    const s0 = handleProvinceLandingBlockadeFrame(state, frame, services, { kind: "enter" });

    // Orbital-only unit rejected
    const bad = handleProvinceLandingBlockadeFrame(s0.state, (s0.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
      kind: "action",
      role: "insurgent",
      action: {
        kind: "landing.surfaceMove",
        payload: {
          planetId: "pln_01",
          origin: { kind: "orbit", planetId: "pln_01" },
          targetEnvironId: "env_a",
          landingUnitIds: ["u_orb_only"],
        },
      },
    });
    assert.equal(bad.step.kind, "fault");

    // Surface-capable unit lands and faces PDB raking fire
    const s1 = handleProvinceLandingBlockadeFrame(s0.state, (s0.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
      kind: "action",
      role: "insurgent",
      action: {
        kind: "landing.surfaceMove",
        payload: {
          planetId: "pln_01",
          origin: { kind: "orbit", planetId: "pln_01" },
          targetEnvironId: "env_a",
          landingUnitIds: ["u_ins_1"],
        },
      },
    });
    assert.equal(s1.step.kind, "await");
    if (s1.step.kind === "await" && s1.step.decision.mode === "single") {
      assert.equal(s1.step.decision.prompt.kind, "space.rakeFire");
    }

    const s2 = handleProvinceLandingBlockadeFrame(s1.state, (s1.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
      kind: "action",
      role: "hegemony",
      action: { kind: "space.rakeFire", payload: { fire: true } },
    });
    assert.ok(s2.state.events?.some((e) => e.kind === "space.raking_fire_resolved"));
    assert.equal(s2.state.events?.some((e) => e.kind === "defense_fire.resolved"), false);
  });

  it("Branch B & space.unloadTransport: Seg 1 move does not bar Branch B, second Seg 4 move is rejected, and unload works", () => {
    const state = makeBaseProvinceState({
      units: {
        u_surf: makeUnit("u_surf", { status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null, movedThisSegment: true }),
        u_cargo: makeUnit("u_cargo", { templateId: "tpl_ins_militia", status: "loaded_cargo", environId: "env_a", planetId: null, carrierUnitId: "u_surf" }),
      },
    });
    const services = makeServices();
    const frame: ProvinceLandingBlockadeFrame = { kind: "province_landing_blockade", frameId: "f_land_3" };
    const s0 = handleProvinceLandingBlockadeFrame(state, frame, services, { kind: "enter" });

    // Branch B succeeds despite movedThisSegment === true from Seg 1
    const s1 = handleProvinceLandingBlockadeFrame(s0.state, (s0.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
      kind: "action",
      role: "insurgent",
      action: {
        kind: "landing.surfaceMove",
        payload: {
          planetId: "pln_01",
          origin: { kind: "environ", environId: "env_a" },
          targetEnvironId: "env_b",
          landingUnitIds: ["u_surf"],
        },
      },
    });
    assert.equal(s1.step.kind, "await");
    assert.equal(s1.state.board?.units["u_surf"]?.environId, "env_b");
    assert.equal(s1.state.board?.units["u_cargo"]?.environId, "env_b");

    // Second Seg 4 move on same unit rejected
    const s2 = handleProvinceLandingBlockadeFrame(s1.state, (s1.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
      kind: "action",
      role: "insurgent",
      action: {
        kind: "landing.surfaceMove",
        payload: {
          planetId: "pln_01",
          origin: { kind: "environ", environId: "env_b" },
          targetEnvironId: "env_a",
          landingUnitIds: ["u_surf"],
        },
      },
    });
    assert.equal(s2.step.kind, "fault");
    if (s2.step.kind === "fault") assert.equal(s2.step.code, "INVARIANT_VIOLATION");

    // Free space.unloadTransport unloads u_cargo at env_b
    const s3 = handleProvinceLandingBlockadeFrame(s1.state, (s1.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
      kind: "action",
      role: "insurgent",
      action: {
        kind: "space.unloadTransport",
        payload: { carrierUnitId: "u_surf", groundUnitId: "u_cargo" },
      },
    });
    assert.equal(s3.step.kind, "await");
    assert.equal(s3.state.board?.units["u_cargo"]?.status, "on_map");
    assert.equal(s3.state.board?.units["u_cargo"]?.carrierUnitId, null);
    assert.ok(s3.state.events?.some((e) => e.kind === "space.transport_unloaded"));
  });
});

describe("Province Orbit-Origin vs Surface-Origin `reaction.move`", () => {
  it("orbit-origin personal transport carries passengerIds, is NOT blocked by military, and uses orbital detection (never base.fire/rakeFire)", () => {
    const state = makeBaseProvinceState({
      activeTurnPhase: "enemy_reaction",
      units: {
        // Phasing insurgent unit in env_a makes env_a reaction-eligible; insurgent orbital unit does NOT block personal transport!
        u_ins_ground: makeUnit("u_ins_ground", { status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null }),
        u_ins_orbit: makeUnit("u_ins_orbit", { status: "in_orbit", planetId: "pln_01", orbitalStackKind: "unintercepted" }),
      },
      operatives: {
        op_heg_lead: makeOp("op_heg_lead", { role: "hegemony", transportId: "trp_heg_shuttle", lane: "mission_stack" }),
        op_heg_pass: makeOp("op_heg_pass", { role: "hegemony", transportId: null, lane: "mission_stack" }),
      },
      transports: {
        trp_heg_shuttle: makeTransport("trp_heg_shuttle", { role: "hegemony", ownerOperativeId: "op_heg_lead", zone: "in_orbit" }),
      },
    });
    const services = makeServices();
    const frame: ReactionFrame = {
      kind: "reaction",
      frameId: "f_react_1",
      reactingRole: "hegemony",
      eligibleDestinationIds: ["env_a"],
      consumedDestinationIds: [],
      currentDestinationId: null,
      usedMoverIds: [],
      reactionAllowed: false,
    };

    const s0 = reactionFrameHandler(state, frame, services, { kind: "enter" });
    assert.equal(s0.step.kind, "await");

    const s1 = reactionFrameHandler(s0.state, (s0.step as { frame: ReactionFrame }).frame, services, {
      kind: "action",
      role: "hegemony",
      action: {
        kind: "reaction.move",
        payload: {
          destinationEnvironId: "env_a",
          operativeId: "op_heg_lead",
          transportId: "trp_heg_shuttle",
          passengerIds: ["op_heg_pass"],
          targetLane: "mission_stack",
        },
      },
    });
    // Completed (no blocking, no base.fire, no rakeFire; orbital detection skipped since phasing insurgent has < 5 strength and doesn't control PDB)
    assert.equal(s1.step.kind, "complete");
    assert.equal(s1.state.board?.operatives["op_heg_lead"]?.environId, "env_a");
    assert.equal(s1.state.board?.operatives["op_heg_pass"]?.environId, "env_a");
    assert.equal(s1.state.board?.transports["trp_heg_shuttle"]?.zone, "on_map");
    assert.equal(s1.state.board?.transports["trp_heg_shuttle"]?.environId, "env_a");
    assert.equal(s1.state.events?.some((e) => e.kind === "reaction.blocked"), false);
  });

  it("surface-origin personal transport rejects passengerIds, while orbit-origin military reaction enforces blocking", () => {
    const state = makeBaseProvinceState({
      activeTurnPhase: "enemy_reaction",
      units: {
        u_ins_ground: makeUnit("u_ins_ground", { status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null }),
        u_ins_orbit: makeUnit("u_ins_orbit", { status: "in_orbit", planetId: "pln_01", orbitalStackKind: "unintercepted" }),
        u_heg_orbit: makeUnit("u_heg_orbit", { role: "hegemony", templateId: "tpl_heg_mob", status: "in_orbit", planetId: "pln_01", orbitalStackKind: "unintercepted" }),
      },
      operatives: {
        op_heg_lead: makeOp("op_heg_lead", { role: "hegemony", environId: "env_b", planetId: null, orbitalStackKind: null, transportId: "trp_heg_shuttle", lane: "mission_stack" }),
        op_heg_pass: makeOp("op_heg_pass", { role: "hegemony", environId: "env_b", planetId: null, orbitalStackKind: null, transportId: null, lane: "mission_stack" }),
      },
      transports: {
        trp_heg_shuttle: makeTransport("trp_heg_shuttle", { role: "hegemony", zone: "on_map", environId: "env_b", planetId: null, orbitalStackKind: null, ownerOperativeId: "op_heg_lead" }),
      },
    });
    const services = makeServices();
    const frame: ReactionFrame = {
      kind: "reaction",
      frameId: "f_react_2",
      reactingRole: "hegemony",
      eligibleDestinationIds: ["env_a"],
      consumedDestinationIds: [],
      currentDestinationId: null,
      usedMoverIds: [],
      reactionAllowed: false,
    };

    // Surface-origin personal transport with passengerIds rejected
    const badSurf = reactionFrameHandler(state, frame, services, {
      kind: "action",
      role: "hegemony",
      action: {
        kind: "reaction.move",
        payload: {
          destinationEnvironId: "env_a",
          operativeId: "op_heg_lead",
          transportId: "trp_heg_shuttle",
          passengerIds: ["op_heg_pass"],
        },
      },
    });
    assert.equal(badSurf.step.kind, "fault");
    if (badSurf.step.kind === "fault") assert.equal(badSurf.step.code, "INVARIANT_VIOLATION");

    // Orbit-origin military reaction is blocked by opposing orbital military unit
    const blockedMil = reactionFrameHandler(state, frame, services, {
      kind: "action",
      role: "hegemony",
      action: {
        kind: "reaction.move",
        payload: {
          destinationEnvironId: "env_a",
          unitId: "u_heg_orbit",
        },
      },
    });
    assert.equal(blockedMil.step.kind, "complete");
    assert.equal(blockedMil.state.board?.units["u_heg_orbit"]?.status, "in_orbit");
    assert.ok(blockedMil.state.events?.some((e) => e.kind === "reaction.blocked"));
  });
});
