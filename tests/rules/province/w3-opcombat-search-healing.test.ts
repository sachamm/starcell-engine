import assert from "node:assert/strict";
import test from "node:test";
import type { CampaignPack, CreatureDef, PossessionDef, SovereignDef } from "../../../engine/core/campaign.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../../engine/core/config.js";
import type { OperativeCombatFrame, SearchFrame } from "../../../engine/core/frames.js";
import { createRng } from "../../../engine/core/rng.js";
import type { GameState, OperativeState, PossessionState, UnitState } from "../../../engine/core/state.js";
import type { HandlerServices, RuleContext } from "../../../engine/rules/contracts.js";
import {
  accumulateGroupBonusDrawDelta,
  buildOperativeCombatProfile,
  computeEffectiveCreatureCombatBigInt,
  handleOperativeCombatFrame,
  markParticipantActed,
  normalizeProvinceActiveDefenders,
  recheckFrozenEnduranceSurvival,
  resolveCombatParticipant,
  resolveCreatureMaxGroupStat,
  resolveProvinceCreatureEncounter,
  scaleResidentCombatBigInt,
  selectPostCasualtyOperativeCombatDecision,
  validateAndResolveCombatItemModes,
} from "../../../engine/rules/operatives/combat.js";
import {
  applyEndOfTurnNaturalHealing,
  applyStartOfTurnActiveHealing,
  isEligibleForActiveHealing,
} from "../../../engine/rules/operatives/healing.js";
import {
  buildSearchProfile,
  computeMilitarySearchUnitStrength,
  handleSearchFrame,
  resolveEligibleDeclaredSearchMode,
  UNSUPPORTED_SUSPENDING_SEARCH_EFFECT,
} from "../../../engine/rules/operatives/search.js";
import {
  activatePossessionMode,
  canActivatePossessionMode,
  rollPerCombatBreakdowns,
} from "../../../engine/rules/possessions/activation.js";
import {
  disposeDetectionElimination,
  findEligibleEliteOfficerTransportRecipients,
  grantReplacementStandardTransport,
  retireProvinceSubstitute,
} from "../../../engine/rules/possessions/disposal.js";
import { createInitialProvinceClock } from "../../../engine/rules/province/fsm.js";
import type { ProvinceBoard, ProvinceState, SovereignRuntimeState } from "../../../engine/rules/province/types.js";

const STD_CLASS = {
  faq: { kind: "object" as const, countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
  as_printed: { kind: "object" as const, countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
};

function makeFixture(opts?: {
  readonly driftAllowsMaintenanceActions?: boolean;
  readonly possessions?: readonly PossessionDef[];
  readonly creatures?: readonly CreatureDef[];
  readonly sovereigns?: readonly SovereignDef[];
}) {
  const defaultPossessions: PossessionDef[] = [
    {
      id: "pos_dual_mode",
      name: "Dual Mode Rig",
      classificationByProfile: STD_CLASS,
      nonRepairable: false,
      modes: [
        {
          id: "mode_a_shield",
          label: "Shield",
          trigger: "on_character_combat",
          durability: { kind: "permanent" },
          effects: [{ kind: "modify_stat", stat: "wound_reduction", delta: 1, duration: "combat", appliesTo: "owner" }],
        },
        {
          id: "mode_b_overcharge",
          label: "Overcharge",
          trigger: "on_character_combat",
          durability: {
            kind: "breakdown",
            failOn: [1, 2, 3, 4, 5, 6],
            rollCadence: "per_combat",
            effectStillApplies: true,
            returnToDeck: true,
          },
          effects: [{ kind: "modify_stat", stat: "combat", delta: 3, duration: "combat", appliesTo: "owner" }],
        },
      ],
    },
    {
      id: "pos_flash_charge",
      name: "Flash Charge",
      classificationByProfile: STD_CLASS,
      nonRepairable: true,
      modes: [
        {
          id: "mode_flash_charge_screen",
          label: "Flash Screen",
          trigger: "on_character_combat",
          durability: { kind: "single_use", returnToDeck: true },
          effects: [
            { kind: "modify_stat", stat: "wound_reduction", delta: 2, duration: "combat_round", appliesTo: "owner" },
            { kind: "modify_stat", stat: "endurance", delta: 1, duration: "combat_round", appliesTo: "owner" },
          ],
        },
      ],
    },
    {
      id: "pos_mental_ward",
      name: "Mental Ward",
      classificationByProfile: STD_CLASS,
      nonRepairable: true,
      modes: [
        {
          id: "mode_mental_ward",
          label: "Mental Ward",
          trigger: "on_character_combat",
          durability: { kind: "single_use", returnToDeck: false },
          effects: [{ kind: "override_rule_flag", flag: "immune_to_mental_creatures" }],
        },
      ],
    },
    {
      id: "pos_scale_a",
      name: "Scale A",
      classificationByProfile: STD_CLASS,
      modes: [
        {
          id: "mode_scale_a",
          label: "Scale A",
          trigger: "on_character_combat",
          durability: { kind: "permanent" },
          effects: [{ kind: "scale_stat", target: "hostile_residents_combat", numerator: 1, denominator: 2, rounding: "down" }],
        },
      ],
    },
    {
      id: "pos_scale_b",
      name: "Scale B",
      classificationByProfile: STD_CLASS,
      modes: [
        {
          id: "mode_scale_b",
          label: "Scale B",
          trigger: "on_character_combat",
          durability: { kind: "permanent" },
          effects: [{ kind: "scale_stat", target: "hostile_residents_combat", numerator: 1, denominator: 3, rounding: "down" }],
        },
      ],
    },
    {
      id: "pos_kestrel_hound",
      name: "Kestrel Hound",
      classificationByProfile: STD_CLASS,
      modes: [
        {
          id: "mode_track_wild",
          label: "Track Wild",
          trigger: "on_search_attempt",
          when: { kind: "environ_type_in", types: ["wild", "fire"] },
          durability: { kind: "permanent" },
          effects: [{ kind: "modify_stat", stat: "search", delta: 1, duration: "phase", appliesTo: "owner" }],
        },
      ],
    },
    {
      id: "pos_orbital_relay_slate",
      name: "Orbital Relay Slate",
      classificationByProfile: STD_CLASS,
      nonRepairable: false,
      modes: [
        {
          id: "mode_relay_scan",
          label: "Relay Scan",
          trigger: "on_search_attempt",
          durability: {
            kind: "breakdown",
            failOn: [1, 2, 3, 4, 5, 6],
            rollCadence: "per_use",
            effectStillApplies: true,
            returnToDeck: true,
          },
          effects: [{ kind: "reveal_enemy_military", scope: "environ", duration: "turn" }],
        },
      ],
    },
    {
      id: "pos_suspending_search",
      name: "Suspending Search Probe",
      classificationByProfile: STD_CLASS,
      modes: [
        {
          id: "mode_suspend_choice",
          label: "Choice Scan",
          trigger: "on_search_attempt",
          durability: { kind: "permanent" },
          effects: [
            {
              kind: "choose_one",
              chooser: "owner",
              onNoneFeasible: "skip",
              options: [{ id: "opt_a", effects: [] }],
            },
          ],
        },
      ],
    },
    {
      id: "pos_field_medikit",
      name: "Field Medikit",
      classificationByProfile: STD_CLASS,
      nonRepairable: false,
      modes: [
        {
          id: "mode_heal",
          label: "Heal",
          trigger: "turn_start",
          durability: {
            kind: "breakdown",
            failOn: [6],
            rollCadence: "per_use",
            effectStillApplies: true,
            returnToDeck: true,
          },
          effects: [{ kind: "heal_operatives", scope: "same_stack", amount: "all" }],
        },
      ],
    },
  ];

  const defaultCreatures: CreatureDef[] = [
    {
      id: "cr_unique_beast",
      name: "Unique Beast",
      attackStat: "combat",
      combat: 4,
      endurance: 4,
      combatMode: "hand_to_hand",
      breakOff: "normal",
      oncePerGame: true,
    },
    {
      id: "cr_security_drones",
      name: "Security Drones",
      attackStat: "combat",
      combat: 3,
      endurance: 2,
      combatMode: "firefight",
      breakOff: "normal",
    },
    {
      id: "cr_mental_wraith",
      name: "Mental Wraith",
      attackStat: "intelligence",
      combat: 5,
      endurance: 3,
      combatMode: "hand_to_hand",
      breakOff: "normal",
    },
    {
      id: "cr_omen_swarm",
      name: "Omen Swarm",
      attackStat: "combat",
      combat: 0,
      endurance: 1,
      combatMode: "non_combat",
      breakOff: "normal",
      onEncounter: [{ kind: "modify_bonus_draws", target: "mission_group", delta: 3 }],
    },
  ];

  const defaultSovereigns: SovereignDef[] = [
    {
      id: "sov_01",
      name: "Sovereign Alpha",
      provinceId: "prov_01",
      homePlanetId: "pln_01",
      homeEnvironId: "env_urban",
      combat: 4,
      endurance: 5,
      groundLeadership: 2,
      spaceLeadership: 1,
      diplomacy: 3,
      sovereignConfig: {
        alignmentEligibility: ["insurgent"],
        activationThreshold: 1,
        localRecruitmentBonus: 1,
      },
    },
  ];

  const campaign = {
    manifest: {
      schemaVersion: "1.0.0",
      id: "cmp_w3_test",
      name: "W3 Test",
      version: "1.0.0",
      engineVersion: "0.1.0",
      license: "MIT",
      defaultPlayerRole: "insurgent",
      playableRoles: ["insurgent", "hegemony"],
      paths: {
        galaxy: "g",
        factions: "f",
        characters: "c",
        missions: "m",
        events: "e",
        units: "u",
        scenarios: "s",
      },
    },
    galaxy: {
      systems: [
        {
          id: "sys_alpha",
          name: "Alpha",
          position: { x: 0, y: 0 },
          planets: [
            {
              id: "pln_01",
              name: "Planet One",
              initialLoyalty: 0,
              initialControl: "hegemony_controlled",
              initialPdbLevel: 1,
              initialPdbStatus: "up",
              environs: [
                {
                  id: "env_urban",
                  name: "Urban Hub",
                  environType: "urban",
                  actionSection: "urban",
                  size: 2,
                  resourceRating: 2,
                },
                {
                  id: "env_wild",
                  name: "Wild Basin",
                  environType: "wild",
                  actionSection: "wild",
                  size: 2,
                  resourceRating: 1,
                },
              ],
            },
          ],
        },
      ],
      creatures: opts?.creatures ?? defaultCreatures,
      speciesProfiles: [
        {
          id: "sp_01",
          name: "Local Residents",
          combat: 6,
          endurance: 4,
          combatMode: "hand_to_hand",
        },
      ],
    },
    factions: [],
    characters: [
      {
        id: "op_ins_01",
        name: "Operative One",
        role: "insurgent",
        combat: 3,
        endurance: 3,
        intelligence: 3,
        leadership: 1,
        diplomacy: 2,
        navigation: 4,
        traits: [
          {
            id: "tr_nav_passive",
            label: "Pathfinder",
            trigger: "passive",
            effects: [{ kind: "modify_stat", stat: "navigation", delta: 1, duration: "passive", appliesTo: "owner" }],
          },
          {
            id: "tr_medic",
            label: "Field Medic",
            trigger: "turn_start",
            effects: [{ kind: "heal_operatives", scope: "same_stack", amount: "all" }],
          },
        ],
      },
      {
        id: "op_ins_02",
        name: "Operative Two",
        role: "insurgent",
        combat: 6,
        endurance: 3,
        intelligence: 2,
        leadership: 0,
        diplomacy: 1,
        navigation: 2,
      },
      {
        id: "op_heg_01",
        name: "Officer One",
        role: "hegemony",
        combat: 5,
        endurance: 4,
        intelligence: 3,
        leadership: 2,
        diplomacy: 1,
        navigation: 2,
        eliteOfficer: true,
      },
      {
        id: "sub_tmpl_ins",
        name: "Substitute Insurgent",
        role: "insurgent",
        combat: 2,
        endurance: 2,
        intelligence: 2,
        leadership: 0,
        diplomacy: 1,
        navigation: 1,
      },
    ],
    missions: [],
    events: { actionCards: [], galacticEvents: [] },
    units: [
      {
        id: "unit_ord",
        name: "Line Troops",
        role: "hegemony",
        environCombat: 3,
        spaceCombat: 2,
        mobile: true,
        cost: 2,
        unitClass: "line",
      },
      {
        id: "unit_spec",
        name: "Ambush Unit",
        role: "hegemony",
        environCombat: 1,
        spaceCombat: 1,
        mobile: true,
        cost: 1,
        unitClass: "specialist_ambush",
      },
    ],
    possessions: {
      possessions: opts?.possessions ?? defaultPossessions,
      transports: [
        {
          id: "trp_heg_std",
          name: "Hegemony Shuttle",
          role: "hegemony",
          maneuver: 2,
          passengers: 2,
          reusableReplacementPool: true,
        },
      ],
    },
    scenarios: [
      {
        id: "scn_w3",
        name: "W3 Scenario",
        turnLimit: 8,
        startingForces: {
          hegemony: {
            units: [],
            operativeIds: ["op_heg_01"],
            transportIds: ["trp_heg_std"],
            possessionIds: [],
          },
          insurgent: {
            units: [],
            operativeIds: ["op_ins_01", "op_ins_02"],
            transportIds: [],
            possessionIds: [],
          },
        },
      },
    ],
    sovereigns: opts?.sovereigns ?? defaultSovereigns,
  } as unknown as CampaignPack;

  const context: RuleContext = {
    campaign,
    ruleset: {
      config: {
        ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
        tier: "province",
        corrections: {
          ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections,
          ...(opts?.driftAllowsMaintenanceActions !== undefined
            ? { driftAllowsMaintenanceActions: opts.driftAllowsMaintenanceActions }
            : {}),
        },
      },
      fingerprint: "fp_w3_test",
    } as unknown as RuleContext["ruleset"],
  };

  const services: HandlerServices = {
    context,
    profiles: {},
    modifiers: {
      forHook: () => [],
      all: [],
    },
  };

  const sovState: SovereignRuntimeState = {
    sovereignId: "sov_01",
    provinceId: "prov_01",
    homePlanetId: "pln_01",
    homeEnvironId: "env_urban",
    activationThreshold: 1,
    alignmentEligibility: ["insurgent"],
    localRecruitmentBonus: 1,
    activeRole: "insurgent",
    controller: "insurgent",
    status: "summoned",
    activated: true,
    capturedOrRemoved: false,
    assassinated: false,
    wounds: 0,
    performedActiveActionThisTurn: false,
    location: { kind: "environ", environId: "env_urban" },
  };

  const province: ProvinceState = {
    clock: createInitialProvinceClock(),
    hqMode: "relocatable_extension",
    allowStationaryOrbitalInterception: false,
    hq: {
      mode: "relocatable_extension",
      currentEnvironId: "env_wild",
      hqRevealed: false,
      hqDestroyed: false,
      cooldownUntilPlayerTurnOrdinal: 0,
      inTransit: null,
      history: [],
    } as unknown as ProvinceState["hq"],
    planets: {
      pln_01: {
        planetId: "pln_01",
        systemId: "sys_alpha",
        provinceId: "prov_01",
        loyalty: 0,
        controlState: "hegemony_controlled",
        pdbLevel: 1,
        pdbStatus: "up",
        pdbTemporarilySuppressed: false,
        isProvincialCapital: false,
        starFaringPopulations: [],
        orbitalRescueUsedThisPhase: false,
        sovereignId: "sov_01",
      },
    },
    spaceUnits: {},
    spaceOperatives: {},
    economy: {
      forcePointsByRole: { insurgent: 0, hegemony: 0 },
      poolRemainingByTemplate: {},
      pendingOffMapReinforcements: [],
    },
    sovereigns: { sov_01: sovState },
    driftStacks: {
      drift_a: {
        driftState: "minor_drift",
        enteredPlayerTurnOrdinal: 1,
        unitIds: [],
        operativeIds: ["op_ins_01", "op_ins_02"],
        transportIds: [],
      },
      drift_b: {
        driftState: "minor_drift",
        enteredPlayerTurnOrdinal: 1,
        unitIds: [],
        operativeIds: ["op_ins_03"],
        transportIds: [],
      },
    } as unknown as NonNullable<ProvinceState["driftStacks"]>,
  };

  const makeOp = (id: string, role: "insurgent" | "hegemony", overrides?: Partial<OperativeState>): OperativeState => ({
    id,
    role,
    environId: "env_urban",
    lane: "mission_stack",
    wounds: 0,
    detected: true,
    actedThisTurn: false,
    disabledThisPhase: false,
    movedThisSegment: false,
    guardedById: null,
    transportId: null,
    activeModifiers: [],
    ...overrides,
  });

  const makePos = (id: string, ownerOperativeId: string | null): PossessionState => ({
    id,
    zone: ownerOperativeId !== null ? "owned" : "deck",
    ownerOperativeId,
    confiscatedByRole: null,
    usedThisPhaseCount: {},
    declaredInContext: null,
  });

  const board: ProvinceBoard = {
    activeTurnPhase: "opposing_search",
    turnLimit: 8,
    province,
    planets: {
      pln_01: {
        id: "pln_01",
        controlState: "hegemony_controlled",
        loyalty: 0,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environIds: ["env_urban", "env_wild"],
      },
    },
    environs: {
      env_urban: {
        id: "env_urban",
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
      env_wild: {
        id: "env_wild",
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
      u_heg_1: {
        id: "u_heg_1",
        templateId: "unit_ord",
        role: "hegemony",
        environId: "env_urban",
        status: "on_map",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
      },
      u_heg_spec_1: {
        id: "u_heg_spec_1",
        templateId: "unit_spec",
        role: "hegemony",
        environId: "env_urban",
        status: "on_map",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
      },
    },
    operatives: {
      op_ins_01: makeOp("op_ins_01", "insurgent"),
      op_ins_02: makeOp("op_ins_02", "insurgent"),
      op_heg_01: makeOp("op_heg_01", "hegemony"),
    },
    possessions: {
      pos_dual_mode: makePos("pos_dual_mode", "op_ins_01"),
      pos_flash_charge: makePos("pos_flash_charge", "op_ins_01"),
      pos_mental_ward: makePos("pos_mental_ward", "op_ins_01"),
      pos_scale_a: makePos("pos_scale_a", "op_ins_01"),
      pos_scale_b: makePos("pos_scale_b", "op_ins_01"),
      pos_kestrel_hound: makePos("pos_kestrel_hound", "op_heg_01"),
      pos_orbital_relay_slate: makePos("pos_orbital_relay_slate", "op_heg_01"),
      pos_suspending_search: makePos("pos_suspending_search", "op_heg_01"),
      pos_field_medikit: makePos("pos_field_medikit", "op_ins_01"),
    },
    transports: {
      trp_heg_std: {
        id: "trp_heg_std",
        role: "hegemony",
        zone: "deck",
        environId: null,
        ownerOperativeId: null,
        damaged: false,
        movedThisSegment: false,
      },
    },
    missionGroups: {
      grp_1: {
        id: "grp_1",
        role: "insurgent",
        environId: "env_urban",
        missionCode: "D",
        memberIds: ["op_ins_01"],
        isCamp: false,
        targetOperativeId: null,
        declaredPossessionIds: [],
        accumulatedLetters: 0,
        bonusDrawDelta: 0,
        banked: false,
        aborted: false,
        searchedThisPhase: false,
        completed: false,
      },
    },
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
      nextEntitySeq: 1,
    },
  };

  const state: GameState = {
    campaignId: "cmp_w3_test",
    scenarioId: "scn_w3",
    revision: 1,
    turn: 1,
    phase: "opposing_search",
    activeTurnRole: "insurgent",
    rng: createRng("0123456789abcdef0123456789abcdef"),
    pendingDecisions: [],
    secretBase: { locationId: null, revealed: false },
    actionLog: [],
    board: board as unknown as NonNullable<GameState["board"]>,
    events: [],
    revealGrants: [],
    lastKnownByRole: { insurgent: [], hegemony: [] },
  };

  return { state, context, services };
}

test("Province repairable breakdown sets inoperative=true and blocks reactivation; rollPerCombatBreakdowns honors chosen mode", () => {
  const { state, context } = makeFixture();

  // Choosing mode_a_shield (permanent) must NOT roll mode_b_overcharge's per_combat breakdown
  const noRoll = rollPerCombatBreakdowns(state, ["pos_dual_mode"], context, {
    pos_dual_mode: "mode_a_shield",
  });
  assert.equal(noRoll.events.length, 0);
  assert.equal(noRoll.state.board!.possessions["pos_dual_mode"]!.zone, "owned");

  // Choosing mode_b_overcharge (repairable, failOn 1..6) sets inoperative=true while staying owned
  const broke = rollPerCombatBreakdowns(state, ["pos_dual_mode"], context, {
    pos_dual_mode: "mode_b_overcharge",
  });
  const posAfter = broke.state.board!.possessions["pos_dual_mode"] as PossessionState & {
    readonly inoperative?: boolean;
  };
  assert.equal(posAfter.zone, "owned");
  assert.equal(posAfter.ownerOperativeId, "op_ins_01");
  assert.equal(posAfter.inoperative, true);

  // Reactivation is blocked while inoperative
  const blocked = canActivatePossessionMode(broke.state, "pos_dual_mode", "mode_a_shield", {
    trigger: "on_character_combat",
    activeTurnRole: "insurgent",
    currentPhase: "search",
    evalContext: { ruleContext: context, actorRole: "insurgent", environId: "env_urban" },
  });
  assert.equal(blocked.ok, false);

  // skipWhenRecheck allows activating a mode whose `when` would otherwise fail
  const skipCheck = activatePossessionMode(
    state,
    "pos_kestrel_hound",
    "mode_track_wild",
    {
      trigger: "on_search_attempt",
      activeTurnRole: "insurgent",
      currentPhase: "search",
      evalContext: { ruleContext: context, actorRole: "hegemony", environId: "env_urban" },
    },
    { skipWhenRecheck: true, skipPersistingStatModifiers: true },
  );
  assert.equal(skipCheck.state.board!.possessions["pos_kestrel_hound"]!.usedThisPhaseCount["mode_track_wild"], 1);
});

test("Province substitute retirement purges revealGrants/lastKnownByRole and increments retiredSubstituteCountByRole; officer transport replacement", () => {
  const { state, context } = makeFixture();
  const subState: GameState = {
    ...state,
    revealGrants: [
      { id: "g1", targetEntityId: "sub_1", viewerRole: "hegemony", expiry: { kind: "permanent" } },
      { id: "g2", targetEntityId: "u_heg_1", viewerRole: "insurgent", expiry: { kind: "permanent" } },
    ],
    lastKnownByRole: {
      insurgent: [],
      hegemony: [
        { entityId: "sub_1", observedTurn: 1, observedSeq: 1, observedEnviron: "env_urban", disclosedFacts: {} },
      ],
    },
    board: {
      ...state.board!,
      operatives: {
        ...state.board!.operatives,
        sub_1: {
          ...state.board!.operatives["op_ins_01"]!,
          id: "sub_1",
          characterDefId: "sub_tmpl_ins",
          isSubstitute: true,
        },
      },
    },
  };

  const retired = retireProvinceSubstitute(subState, "sub_1");
  assert.equal(retired.board!.operatives["sub_1"], undefined);
  assert.equal(retired.board!.retiredSubstituteCountByRole?.insurgent, 1);
  assert.deepEqual(
    retired.revealGrants?.map((g) => g.targetEntityId),
    ["u_heg_1"],
  );
  assert.equal(retired.lastKnownByRole?.hegemony.length, 0);

  // Also test detection elimination retiring a substitute
  const detElim = disposeDetectionElimination(subState, "trp_heg_std", ["sub_1"], "insurgent");
  assert.equal(detElim.state.board!.operatives["sub_1"], undefined);
  assert.equal(detElim.state.board!.retiredSubstituteCountByRole?.insurgent, 1);

  // Elite officer replacement transport
  const recipients = findEligibleEliteOfficerTransportRecipients(state, context);
  assert.deepEqual(
    recipients.map((o) => o.id),
    ["op_heg_01"],
  );
  const granted = grantReplacementStandardTransport(state, "op_heg_01", context);
  assert.equal(granted.transportId, "trp_heg_std");
  assert.equal(granted.state.board!.operatives["op_heg_01"]!.transportId, "trp_heg_std");
});

test("validateAndResolveCombatItemModes: multi-mode default/explicit, squad rejection, single_use endurance expiry, and post-posture mental immunity (0 rolls)", () => {
  const { state, context, services } = makeFixture();

  // Squad engage rejects declared items
  const squadRejected = validateAndResolveCombatItemModes(
    state,
    {
      source: "squad",
      side: "attacker",
      environId: "env_urban",
      participantIds: ["u_heg_1"],
      combatMode: "firefight",
      round: 1,
      declaredItemIds: ["pos_dual_mode"],
    },
    context,
  );
  assert.equal(squadRejected.ok, false);

  // Omitted-key default picks first eligible non-single_use (mode_a_shield)
  const defPick = validateAndResolveCombatItemModes(
    state,
    {
      source: "operatives",
      side: "defender",
      environId: "env_urban",
      participantIds: ["op_ins_01"],
      combatMode: "hand_to_hand",
      round: 1,
      declaredItemIds: ["pos_dual_mode"],
    },
    context,
  );
  assert.equal(defPick.ok, true);
  if (defPick.ok) {
    assert.equal(defPick.resolvedModes["pos_dual_mode"], "mode_a_shield");
    assert.equal(defPick.snapshots[0]!.ownerStatDeltas.wound_reduction, 1);
    assert.equal(defPick.snapshots[0]!.ownerStatDeltas.combat, undefined);
  }

  // Omitted-key fallback picks single_use mode_flash_charge_screen with duration "combat_round"
  const singleUsePick = validateAndResolveCombatItemModes(
    state,
    {
      source: "operatives",
      side: "defender",
      environId: "env_urban",
      participantIds: ["op_ins_01"],
      combatMode: "firefight",
      round: 1,
      declaredItemIds: ["pos_flash_charge"],
    },
    context,
  );
  assert.equal(singleUsePick.ok, true);
  if (singleUsePick.ok) {
    assert.equal(singleUsePick.resolvedModes["pos_flash_charge"], "mode_flash_charge_screen");
    assert.equal(singleUsePick.snapshots[0]!.duration, "combat_round");
    assert.equal(singleUsePick.snapshots[0]!.expiresAfterRound, 1);
    assert.equal(singleUsePick.snapshots[0]!.ownerStatDeltas.endurance, 1);
  }

  // recheckFrozenEnduranceSurvival eliminates operative whose wounds >= base endurance once +1 endurance expires
  const woundedState: GameState = {
    ...state,
    board: {
      ...state.board!,
      operatives: {
        ...state.board!.operatives,
        op_ins_01: { ...state.board!.operatives["op_ins_01"]!, wounds: 3 },
      },
    },
  };
  const rechecked = recheckFrozenEnduranceSurvival(woundedState, ["op_ins_01"], context, {});
  assert.deepEqual(rechecked.killedIds, ["op_ins_01"]);
  assert.equal(rechecked.state.board!.operatives["op_ins_01"]!.lane, "eliminated");

  // Post-posture mental creature immunity skips combat with 0 break-off / 0 combat RNG draws
  const mentalFrame: OperativeCombatFrame = {
    kind: "operative_combat",
    frameId: "oc_mental",
    source: "creature",
    environId: "env_urban",
    attackerRole: null,
    defenderRole: "insurgent",
    attackerIds: [],
    defenderIds: ["op_ins_01"],
    activeDefenderIds: ["op_ins_01"],
    inactiveDefenderIds: [],
    round: 1,
    weaponMode: "hand_to_hand",
    objective: "kill",
    posture: null,
    modifiers: { creatureId: "cr_mental_wraith" },
    rolls: null,
    pendingWoundAllocations: {},
    combatCaptiveIds: [],
    returnStage: "posture",
  };
  const postureRes = handleOperativeCombatFrame(state, mentalFrame, services, {
    kind: "action",
    role: "insurgent",
    action: {
      kind: "opcombat.posture",
      payload: {
        activeDefenderIds: ["op_ins_01"],
        breakOff: "all",
        declaredItemIds: ["pos_mental_ward"],
      },
    },
  });
  assert.equal(postureRes.step.kind, "continue");
  if (postureRes.step.kind === "continue") {
    const rngBefore = JSON.stringify(postureRes.state.rng);
    const resolveRes = handleOperativeCombatFrame(
      postureRes.state,
      postureRes.step.frame as OperativeCombatFrame,
      services,
      { kind: "enter" },
    );
    assert.equal(resolveRes.step.kind, "complete");
    if (resolveRes.step.kind === "complete") {
      assert.equal(resolveRes.step.result.payload["skipped"], "immune_to_mental_creatures");
    }
    assert.equal(JSON.stringify(resolveRes.state.rng), rngBefore);
    assert.equal(resolveRes.state.board!.possessions["pos_mental_ward"]!.zone, "removed");
  }
});

test("Creature onEncounter modify_bonus_draws accumulates & clamps [-16, +16] before non_combat early return; 4-case defeated-unique fallback", () => {
  const { state, context, services } = makeFixture();
  assert.equal(accumulateGroupBonusDrawDelta(accumulateGroupBonusDrawDelta(accumulateGroupBonusDrawDelta(8, 8), 8), -8), 8);
  assert.equal(accumulateGroupBonusDrawDelta(16, 8), 16);
  assert.equal(accumulateGroupBonusDrawDelta(-16, -8), -16);

  const nonCombatFrame: OperativeCombatFrame = {
    kind: "operative_combat",
    frameId: "oc_omen",
    source: "creature",
    environId: "env_urban",
    attackerRole: null,
    defenderRole: "insurgent",
    attackerIds: [],
    defenderIds: ["op_ins_01"],
    activeDefenderIds: ["op_ins_01"],
    inactiveDefenderIds: [],
    round: 1,
    weaponMode: null,
    objective: null,
    posture: null,
    modifiers: { creatureId: "cr_omen_swarm", groupId: "grp_1" },
    rolls: null,
    pendingWoundAllocations: {},
    combatCaptiveIds: [],
    returnStage: "engage",
  };
  const res = handleOperativeCombatFrame(state, nonCombatFrame, services, { kind: "enter" });
  assert.equal(res.step.kind, "complete");
  assert.equal(res.state.board!.missionGroups["grp_1"]!.bonusDrawDelta, 3);

  // 4-case resolveProvinceCreatureEncounter
  // Case 1: native unique unused
  const c1 = resolveProvinceCreatureEncounter(state, "cr_unique_beast", "env_urban", "insurgent", context, {
    kind: "security_drones",
    creatureId: "cr_security_drones",
  });
  assert.deepEqual(c1, { kind: "creature", creatureId: "cr_unique_beast" });

  const defeatedState: GameState = {
    ...state,
    board: { ...state.board!, oncePerGameCreaturesUsed: ["cr_unique_beast"] },
  };
  // Case 2: defeated unique + security_drones + opponent (hegemony) controls planet
  const c2 = resolveProvinceCreatureEncounter(defeatedState, "cr_unique_beast", "env_urban", "insurgent", context, {
    kind: "security_drones",
    creatureId: "cr_security_drones",
  });
  assert.deepEqual(c2, { kind: "security_drones", creatureId: "cr_security_drones" });

  // Case 3: defeated unique + zero fallback
  const c3 = resolveProvinceCreatureEncounter(defeatedState, "cr_unique_beast", "env_urban", "insurgent", context, null);
  assert.deepEqual(c3, { kind: "none", reason: "once_per_game_no_fallback" });

  // Case 4: defeated unique + security_drones + planet NOT controlled by opponent (hegemony acting on hegemony planet)
  const c4 = resolveProvinceCreatureEncounter(defeatedState, "cr_unique_beast", "env_urban", "hegemony", context, {
    kind: "security_drones",
    creatureId: "cr_security_drones",
  });
  assert.deepEqual(c4, { kind: "none", reason: "fallback_control_ineligible" });
});

test("Sovereign combat participant, wounded combat=0, markParticipantActed, and BigInt resident/creature scaling", () => {
  const { state, context } = makeFixture();

  // Summoned sovereign combat = Math.max(0, 4 - 0) = 4
  const sovPart = resolveCombatParticipant(state, "sov_01", context);
  assert.ok(sovPart !== null && sovPart.kind === "sovereign");
  assert.equal(sovPart.combat, 4);
  assert.equal(sovPart.alive, true);

  // markParticipantActed sets performedActiveActionThisTurn on sovereign
  const actedState = markParticipantActed(state, "sov_01");
  const pBoard = actedState.board as unknown as ProvinceBoard;
  assert.equal(pBoard.province.sovereigns["sov_01"]!.performedActiveActionThisTurn, true);

  // BigInt resident scaling exact floor & ceil vectors
  assert.equal(scaleResidentCombatBigInt(3, 3_002_399_751_580_333n, 4_503_599_627_370_500n, "down"), 1n);
  assert.equal(scaleResidentCombatBigInt(3, 3_002_399_751_580_331n, 4_503_599_627_370_496n, "up"), 3n);

  // Canonical manifest-order last-wins residentsScale ([A, B] and [B, A] both yield B = 1/3 -> 2)
  const resAB = buildOperativeCombatProfile(
    state,
    {
      source: "hostile_residents",
      environId: "env_urban",
      speciesId: "sp_01",
      activeDefenderIds: ["op_ins_01"],
      defenderDeclaredItemIds: ["pos_scale_a", "pos_scale_b"],
    },
    context,
  );
  const resBA = buildOperativeCombatProfile(
    state,
    {
      source: "hostile_residents",
      environId: "env_urban",
      speciesId: "sp_01",
      activeDefenderIds: ["op_ins_01"],
      defenderDeclaredItemIds: ["pos_scale_b", "pos_scale_a"],
    },
    context,
  );
  assert.equal(resAB.attackerCombat, 2);
  assert.equal(resBA.attackerCombat, 2);

  // computeEffectiveCreatureCombatBigInt: 0n-floored signed growth.strength
  const negGrowthCreature: CreatureDef = {
    id: "cr_neg",
    name: "Fading Beast",
    attackStat: "combat",
    combat: 1,
    endurance: 3,
    combatMode: "hand_to_hand",
    breakOff: "normal",
    growth: { fromRound: 1, everyRounds: 1, strength: -2, endurance: 0 },
  };
  assert.equal(computeEffectiveCreatureCombatBigInt(negGrowthCreature, 1, 0, ["op_ins_01"], state, context), 0n);

  // resolveCreatureMaxGroupStat includes passive authored trait (+1 navigation -> 4 + 1 = 5)
  assert.equal(resolveCreatureMaxGroupStat(state, ["op_ins_01"], "navigation", context), 5);

  // normalizeProvinceActiveDefenders: excludes disabled, canonicalizes operative before sovereign
  const disabledState: GameState = {
    ...state,
    board: {
      ...state.board!,
      operatives: {
        ...state.board!.operatives,
        op_ins_02: { ...state.board!.operatives["op_ins_02"]!, disabledThisPhase: true },
      },
    },
  };
  assert.deepEqual(
    normalizeProvinceActiveDefenders(disabledState, ["sov_01", "op_ins_01", "op_ins_02"], ["sov_01", "op_ins_01", "op_ins_02"], context),
    ["op_ins_01", "sov_01"],
  );
  assert.deepEqual(
    normalizeProvinceActiveDefenders(disabledState, ["op_ins_01", "op_ins_02"], ["op_ins_02"], context),
    ["op_ins_01"],
  );

  // BigInt cancellation in buildOperativeCombatProfile
  const bigCancel = buildOperativeCombatProfile(
    state,
    {
      source: "operatives",
      environId: "env_urban",
      attackerComponents: [Number.MAX_SAFE_INTEGER, 2],
      defenderComponents: [Number.MAX_SAFE_INTEGER],
    },
    context,
  );
  assert.equal(bigCancel.diff, 2);
  assert.equal(bigCancel.baseColumn, 6);

  // selectPostCasualtyOperativeCombatDecision detects sole disabled defender
  const soleDisabledDecision = selectPostCasualtyOperativeCombatDecision(
    disabledState,
    {
      source: "operatives",
      attackerIds: ["op_heg_01"],
      defenderIds: ["op_ins_02"],
      attackerRole: "hegemony",
      defenderRole: "insurgent",
      round: 1,
    },
    context,
  );
  assert.deepEqual(soleDisabledDecision, {
    kind: "resolve_disabled",
    targetId: "op_ins_02",
    victorRole: "hegemony",
  });
});

test("Search: computeMilitarySearchUnitStrength, pos_kestrel_hound conditional, pos_orbital_relay_slate reveal_enemy_military, and UNSUPPORTED_SUSPENDING_SEARCH_EFFECT", () => {
  const { state, context, services } = makeFixture();

  // Mixed ordinary (3) + specialist_ambush (1) -> 3 (NOT 4)
  assert.equal(computeMilitarySearchUnitStrength(state, "env_urban", "hegemony", context), 3);

  // Lone specialist_ambush -> 1
  const { u_heg_1: _drop, ...onlySpec } = state.board!.units;
  const specOnlyState: GameState = {
    ...state,
    board: { ...state.board!, units: onlySpec as Readonly<Record<string, UnitState>> },
  };
  assert.equal(computeMilitarySearchUnitStrength(specOnlyState, "env_urban", "hegemony", context), 1);

  // pos_kestrel_hound eligible in Wild (+1 search) and ineligible in Urban
  const urbanCheck = resolveEligibleDeclaredSearchMode(
    state,
    "pos_kestrel_hound",
    { actorRole: "hegemony", environId: "env_urban", searcherKind: "operative" },
    context,
  );
  assert.equal(urbanCheck.ok, false);

  const wildState: GameState = {
    ...state,
    board: {
      ...state.board!,
      operatives: {
        ...state.board!.operatives,
        op_heg_01: { ...state.board!.operatives["op_heg_01"]!, environId: "env_wild" },
        op_ins_01: { ...state.board!.operatives["op_ins_01"]!, environId: "env_wild" },
      },
    },
  };
  const wildCheck = resolveEligibleDeclaredSearchMode(
    wildState,
    "pos_kestrel_hound",
    { actorRole: "hegemony", environId: "env_wild", searcherKind: "operative" },
    context,
  );
  assert.equal(wildCheck.ok, true);
  const wildProfile = buildSearchProfile(
    wildState,
    {
      environId: "env_wild",
      searchType: "operative",
      searchingRole: "hegemony",
      searcherIds: ["op_heg_01"],
      declaredSearcherItemIds: ["pos_kestrel_hound"],
    },
    context,
  );
  assert.equal(wildProfile.searchValue, 4); // base intelligence 3 + kestrel_hound 1

  // Suspending choose_one search mode triggers UNSUPPORTED_SUSPENDING_SEARCH_EFFECT fault
  const baseSearchFrame: SearchFrame = {
    kind: "search",
    frameId: "srch_1",
    searchingRole: "hegemony",
    targetEnvironId: "env_urban",
    targetGroupId: "grp_1",
    remainingSearchTypes: ["operative"],
    chosenOrder: [],
    detachedOperativeIds: [],
    revealedMilitaryGrantIds: [],
    consumedSearcherIds: [],
    returnStage: "choose_order",
  };
  const suspendRes = handleSearchFrame(state, baseSearchFrame, services, {
    kind: "action",
    role: "hegemony",
    action: {
      kind: "search.declare",
      payload: {
        searchType: "operative",
        searcherIds: ["op_heg_01"],
        declaredItemIds: ["pos_suspending_search"],
      },
    },
  });
  assert.equal(suspendRes.step.kind, "fault");
  if (suspendRes.step.kind === "fault") {
    assert.equal(suspendRes.step.code, UNSUPPORTED_SUSPENDING_SEARCH_EFFECT);
  }

  // pos_orbital_relay_slate dispatches reveal_enemy_military and becomes inoperative on breakdown (failOn 1..6)
  const insUnitState: GameState = {
    ...state,
    board: {
      ...state.board!,
      units: {
        ...state.board!.units,
        u_ins_1: {
          id: "u_ins_1",
          templateId: "unit_ord",
          role: "insurgent",
          environId: "env_urban",
          status: "on_map",
          originEnvironId: null,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: false,
        },
      },
    },
  };
  const declRes = handleSearchFrame(insUnitState, baseSearchFrame, services, {
    kind: "action",
    role: "hegemony",
    action: {
      kind: "search.declare",
      payload: {
        searchType: "operative",
        searcherIds: ["op_heg_01"],
        declaredItemIds: ["pos_orbital_relay_slate"],
      },
    },
  });
  assert.equal(declRes.step.kind, "await");
  assert.ok(declRes.state.board!.searchersConsumedThisPhase?.includes("op_heg_01"));
  assert.ok(declRes.state.board!.hqSearchGroupsUsedThisPhase?.includes("grp_1"));
  if (declRes.step.kind === "await") {
    const respRes = handleSearchFrame(declRes.state, declRes.step.frame as SearchFrame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "search.respond", payload: { declaredItemIds: [] } },
    });
    assert.ok(respRes.state.revealGrants?.some((g) => g.targetEntityId === "u_ins_1" && g.viewerRole === "hegemony"));
    const relayPos = respRes.state.board!.possessions["pos_orbital_relay_slate"] as PossessionState & {
      readonly inoperative?: boolean;
    };
    assert.equal(relayPos.zone, "owned");
    assert.equal(relayPos.inoperative, true);
  }
});

test("Province healing: surface, orbit, drift (same-entry vs cross-drift-entry & driftAllowsMaintenanceActions), and natural healing exemptions", () => {
  const { state, context } = makeFixture({ driftAllowsMaintenanceActions: true });

  // Orbit active healing: heals co-located orbital stack operative, ignores different orbital stack
  const orbitState: GameState = {
    ...state,
    phase: "active_healing",
    board: {
      ...state.board!,
      operatives: {
        ...state.board!.operatives,
        op_ins_01: {
          ...state.board!.operatives["op_ins_01"]!,
          environId: null,
          planetId: "pln_01",
          orbitalStackKind: "unintercepted",
          wounds: 2,
        },
        op_ins_02: {
          ...state.board!.operatives["op_ins_02"]!,
          environId: null,
          planetId: "pln_01",
          orbitalStackKind: "unintercepted",
          wounds: 1,
        },
      },
    },
  };
  assert.equal(isEligibleForActiveHealing(orbitState, "op_ins_02", context), true);
  const orbitHealed = applyStartOfTurnActiveHealing(
    orbitState,
    "insurgent",
    { kind: "medic", operativeId: "op_ins_01" },
    context,
  );
  assert.equal(orbitHealed.state.board!.operatives["op_ins_01"]!.wounds, 0);
  assert.equal(orbitHealed.state.board!.operatives["op_ins_02"]!.wounds, 0);

  // Drift active healing: heals same drift entry (drift_a), rejects cross-drift-entry (drift_b) in same system
  const driftState: GameState = {
    ...state,
    phase: "active_healing",
    board: {
      ...state.board!,
      operatives: {
        ...state.board!.operatives,
        op_ins_01: {
          ...state.board!.operatives["op_ins_01"]!,
          environId: null,
          planetId: null,
          driftSystemId: "sys_alpha",
          wounds: 1,
        },
        op_ins_02: {
          ...state.board!.operatives["op_ins_02"]!,
          environId: null,
          planetId: null,
          driftSystemId: "sys_alpha",
          wounds: 2,
        },
        op_ins_03: {
          ...state.board!.operatives["op_ins_02"]!,
          id: "op_ins_03",
          environId: null,
          planetId: null,
          driftSystemId: "sys_alpha",
          wounds: 2,
        },
      },
    },
  };
  assert.equal(isEligibleForActiveHealing(driftState, "op_ins_02", context), true);
  assert.equal(isEligibleForActiveHealing(driftState, "op_ins_03", context), false);
  const driftHealed = applyStartOfTurnActiveHealing(
    driftState,
    "insurgent",
    { kind: "medic", operativeId: "op_ins_01" },
    context,
  );
  assert.equal(driftHealed.state.board!.operatives["op_ins_02"]!.wounds, 0);
  assert.equal(driftHealed.state.board!.operatives["op_ins_03"]!.wounds, 2);

  // driftAllowsMaintenanceActions: false blocks drift active healing
  const { context: strictCtx } = makeFixture({ driftAllowsMaintenanceActions: false });
  assert.equal(isEligibleForActiveHealing(driftState, "op_ins_02", strictCtx), false);

  // Natural healing: undisturbed prisoner & involuntary search defender heal (actedThisTurn: false); acted operative does not
  const natState: GameState = {
    ...state,
    board: {
      ...state.board!,
      operatives: {
        ...state.board!.operatives,
        op_ins_01: { ...state.board!.operatives["op_ins_01"]!, lane: "prisoner", wounds: 2, actedThisTurn: false },
        op_ins_02: { ...state.board!.operatives["op_ins_02"]!, lane: "mission_stack", wounds: 2, actedThisTurn: false },
        op_ins_acted: { ...state.board!.operatives["op_ins_02"]!, id: "op_ins_acted", wounds: 2, actedThisTurn: true },
      },
    },
  };
  const natRes = applyEndOfTurnNaturalHealing(natState, "insurgent", context);
  assert.equal(natRes.state.board!.operatives["op_ins_01"]!.wounds, 0);
  assert.equal(natRes.state.board!.operatives["op_ins_02"]!.wounds, 0);
  assert.equal(natRes.state.board!.operatives["op_ins_acted"]!.wounds, 2);
});

test("Province combat item.respond maps active_missions to mission across engage and posture stages", () => {
  const breachItem: PossessionDef = {
    id: "pos_breach_test",
    name: "Breach Test",
    classificationByProfile: STD_CLASS,
    nonRepairable: false,
    modes: [
      {
        id: "mode_breach_pdb",
        label: "Flip Opponent PDB Down",
        trigger: "on_activated_use",
        activationWindows: [{ turn: "actor", phase: "mission" }],
        when: { kind: "base_state", owner: "opponent", status: "up" },
        durability: { kind: "single_use", returnToDeck: true },
        effects: [{ kind: "set_pdb_status", owner: "opponent", status: "down" }],
      },
    ],
  };

  for (const returnStage of ["engage", "posture"] as const) {
    const { state, services } = makeFixture({ possessions: [breachItem] });
    const baseBoard = state.board! as ProvinceBoard;
    const activeState: GameState = {
      ...state,
      phase: "active_missions",
      activeTurnRole: "insurgent",
      board: {
        ...baseBoard,
        planets: {
          ...baseBoard.planets,
          pln_01: {
            ...baseBoard.planets["pln_01"]!,
            controlState: "hegemony_controlled",
            pdbStatus: "up",
          },
        },
        possessions: {
          pos_breach_test: {
            id: "pos_breach_test",
            zone: "owned",
            ownerOperativeId: "op_ins_01",
            confiscatedByRole: null,
            usedThisPhaseCount: {},
            declaredInContext: null,
          },
        },
      },
    };
    const frame: OperativeCombatFrame = {
      kind: "operative_combat",
      frameId: `frame_breach_${returnStage}`,
      environId: "env_urban",
      source: "operatives",
      attackerRole: "hegemony",
      defenderRole: "insurgent",
      attackerIds: ["op_heg_01"],
      defenderIds: ["op_ins_01"],
      activeDefenderIds: ["op_ins_01"],
      inactiveDefenderIds: [],
      round: 2,
      weaponMode: null,
      objective: "kill",
      posture: null,
      modifiers: {},
      rolls: null,
      pendingWoundAllocations: {},
      combatCaptiveIds: [],
      returnStage,
    };
    const res = handleOperativeCombatFrame(activeState, frame, services, {
      kind: "action",
      role: "insurgent",
      action: {
        kind: "item.respond",
        payload: { possessionId: "pos_breach_test", modeId: "mode_breach_pdb" },
      },
    });
    assert.equal(res.step.kind, "continue", `stage ${returnStage} should continue without fault`);
    assert.equal(res.state.board!.planets["pln_01"]!.pdbStatus, "down");
    assert.equal(res.state.board!.possessions["pos_breach_test"]!.zone, "deck");
  }
});
