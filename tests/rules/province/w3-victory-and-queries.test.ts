import assert from "node:assert/strict";
import test from "node:test";
import type {
  CampaignPack,
  CharacterDef,
  CreatureDef,
  MissionDef,
  PossessionDef,
  ScenarioDef,
  SovereignDef,
  SpeciesProfileDef,
  StarSystemDef,
  UnitTemplateDef,
  VictoryConditionAstDef,
} from "../../../engine/core/campaign.js";
import type { ObservedState, PublicCatalog } from "../../../engine/core/client.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG, type RulesetConfig } from "../../../engine/core/config.js";
import type { StabilizationFrame } from "../../../engine/core/frames.js";
import type { ObservedStateV2 } from "../../../engine/core/observation.js";
import { createRng } from "../../../engine/core/rng.js";
import type { GameState, StarSystemBoardState } from "../../../engine/core/state.js";
import type { HandlerServices, RuleContext } from "../../../engine/rules/contracts.js";
import { createInitialHqState } from "../../../engine/rules/hq/relocatable.js";
import { runInterphase } from "../../../engine/rules/interphase.js";
import { politicsProfileProvider } from "../../../engine/rules/politics/profiles.js";
import { stabilizationFrameHandler } from "../../../engine/rules/politics/stabilization.js";
import type { ProvinceClock, ProvinceState } from "../../../engine/rules/province/types.js";
import {
  evaluateProvincePredicate,
  evaluateVictoryConditionAst,
  scoreVictoryConditionAst,
  type VictorySnapshot,
} from "../../../engine/rules/province/victory.js";
import {
  computeEffectiveCreatureCombatBigInt,
  computeReshuffleAwareMissionOdds,
  createRulesQuerySet,
  normalizeProvinceActiveDefenders,
  previewDeterminedAssault,
  previewDominoCascade,
  previewHqDisclosure,
  previewHqRelocation,
  previewHqSweep,
  previewHyperjump,
  previewOrbitalInterception,
  previewOrbitalLanding,
  previewRakingFire,
  previewRepairCheck,
  previewSpaceCombat,
  resolveCreatureMaxGroupStat,
  resolveEffectiveMissionBonusDraws,
  resolveEffectiveMissionMinLetters,
  scaleResidentCombatBigInt,
} from "../../../engine/rules/queries/index.js";
import {
  computeInsurgentVp,
  evaluateInstantVictory,
  evaluateTurnLimitVictory,
} from "../../../engine/rules/victory.js";

const queries = createRulesQuerySet();

function makeClock(overrides?: Partial<ProvinceClock>): ProvinceClock {
  return {
    gameTurn: overrides?.gameTurn ?? 4,
    strategicStage: overrides?.strategicStage ?? "control_checkpoint",
    playerTurnOrdinal: overrides?.playerTurnOrdinal ?? 8,
    turnSlot: overrides?.turnSlot ?? 2,
    activeRole: overrides?.activeRole ?? "hegemony",
    phase: overrides?.phase ?? "control_checkpoint_victory",
    segment: overrides?.segment ?? "control_checkpoint",
    interruptStack: overrides?.interruptStack ?? [],
  };
}

function makeProvinceRuleset(overrides?: Partial<RulesetConfig>): RulesetConfig {
  return {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tier: "province",
    variantProfile: "standard",
    hqMode: overrides?.hqMode ?? "relocatable_extension",
    variantFlags: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
      ...(overrides?.variantFlags ?? {}),
    },
    ...(overrides?.corrections !== undefined ? { corrections: overrides.corrections } : {}),
    ...(overrides?.tableOverrides !== undefined ? { tableOverrides: overrides.tableOverrides } : {}),
  };
}

function buildStandardAst(overrides?: Partial<VictoryConditionAstDef>): VictoryConditionAstDef {
  return {
    instantPredicates: overrides?.instantPredicates ?? [
      {
        id: "heg_hq_revealed_zero_ins",
        winner: "hegemony",
        evaluationWindow: "end_of_hegemony_player_turn",
        condition: {
          kind: "all_of",
          predicates: [
            { kind: "hq_revealed" },
            { kind: "controlled_planet_count", role: "insurgent", op: "eq", count: 0 },
          ],
        },
      },
      {
        id: "ins_all_heg_ops_out",
        winner: "insurgent",
        evaluationWindow: "immediate",
        condition: { kind: "min_operatives_neutralized", targetRole: "hegemony", count: "all" },
      },
    ],
    endOfGameScoring: overrides?.endOfGameScoring ?? {
      id: "ast_deadline_vp",
      turnDeadline: 6,
      evaluationWindow: "end_of_game_turn",
      tieBreaker: "hegemony",
      deadlineScoreThreshold: { role: "insurgent", minScore: 10 },
      schedules: [
        {
          scoringRole: "insurgent",
          metric: "planets_in_control_state",
          subject: { kind: "all_planets" },
          controlStates: ["insurgent_controlled"],
          weight: 7,
        },
        {
          scoringRole: "insurgent",
          metric: "planets_at_loyalty",
          subject: { kind: "all_planets" },
          loyalty: -2,
          excludeControlStates: ["rebellion", "insurgent_controlled"],
          weight: 1,
        },
        {
          scoringRole: "insurgent",
          metric: "operatives_captured",
          subject: { kind: "role", role: "hegemony" },
          weight: 2,
        },
        {
          scoringRole: "insurgent",
          metric: "operatives_eliminated",
          subject: { kind: "role", role: "hegemony" },
          weight: 3,
        },
      ],
    },
    terminalPrecedence: overrides?.terminalPrecedence ?? [
      "heg_hq_revealed_zero_ins",
      "ins_all_heg_ops_out",
      "ast_deadline_vp",
    ],
  };
}

function makeMinimalProvinceFixture(ast: VictoryConditionAstDef, hqRevealed = false) {
  const systems: StarSystemDef[] = [
    {
      id: "sys_01",
      name: "Sector One",
      spaceRoutes: [{ toSystemId: "sys_02", jumpDistance: 2 }],
      planets: [
        {
          id: "pln_01",
          name: "World One",
          defaultPdbLevel: 0,
          earlyStart: 0,
          lateStart: 0,
          starFaringPopulations: ["pop_a"],
          environs: [
            {
              id: "env_01",
              name: "Env One",
              environType: "urban",
              actionSection: "urban",
              size: 2,
              resourceRating: 2,
              coupRating: 1,
              speciesTags: ["sp_01"],
              creatureId: "cr_01",
            },
          ],
        },
      ],
    },
    {
      id: "sys_02",
      name: "Sector Two",
      spaceRoutes: [{ toSystemId: "sys_01", jumpDistance: 2 }],
      planets: [
        {
          id: "pln_02",
          name: "World Two",
          defaultPdbLevel: 0,
          earlyStart: 0,
          lateStart: 0,
          starFaringPopulations: ["pop_a"],
          environs: [
            {
              id: "env_02",
              name: "Env Two",
              environType: "wild",
              actionSection: "wild",
              size: 3,
              resourceRating: 1,
              coupRating: null,
              speciesTags: [],
              creatureId: null,
            },
          ],
        },
      ],
    },
  ];

  // Deliberately divergent legacy schedule & instantVictory (must be ignored on Province!)
  const scenario: ScenarioDef = {
    id: "scn_prov",
    name: "Province Test",
    setupMode: "early_uprising",
    turnLimit: 6,
    activeSystemIds: ["sys_01", "sys_02"],
    ruleset: makeProvinceRuleset(),
    victorySchedule: {
      insurgentControlledPlanet: 99,
      rebellionPlanet: 50,
      unrestNonRebellionPlanet: 40,
      patrioticPlanet: -40,
      killedEnemyOperative: 88,
      capturedEnemyOperative: 77,
      killedFriendlyOperative: -88,
      capturedFriendlyOperative: -77,
      insurgentIntelObjective: 66,
      hegemonyIntelObjective: -66,
      vpThreshold: 999,
    },
    instantVictory: {
      insurgent: { kind: "any_planet_controlled", role: "insurgent" },
      hegemony: { kind: "any_planet_controlled", role: "hegemony" },
    },
    victoryConditionAst: ast,
    startingForces: {
      insurgent: { units: [], operativeIds: [], transportIds: [], possessionIds: [] },
      hegemony: { units: [], operativeIds: [], transportIds: [] },
    },
    reinforcements: [],
    reserveOperativeIds: [],
  };

  const units: UnitTemplateDef[] = [
    {
      id: "unit_heg_line",
      name: "Line Troopers",
      role: "hegemony",
      category: "line",
      unitClass: "ground",
      environCombat: 3,
      spaceCombat: 2,
      mobile: true,
      hiddenStrength: true,
      forcePointCost: 2,
      availableTiers: ["star_system", "province"],
    },
    {
      id: "unit_heg_heavy",
      name: "Heavy Guard",
      role: "hegemony",
      category: "line",
      unitClass: "ground",
      environCombat: 5,
      spaceCombat: 3,
      mobile: true,
      hiddenStrength: true,
      forcePointCost: 4,
      availableTiers: ["province"],
    },
    {
      id: "unit_heg_spec",
      name: "Ambush Unit",
      role: "hegemony",
      category: "patrol",
      unitClass: "specialist_ambush",
      environCombat: 1,
      spaceCombat: 1,
      mobile: true,
      hiddenStrength: true,
      forcePointCost: 2,
      availableTiers: ["province"],
    },
  ];

  const characters: CharacterDef[] = [
    {
      id: "op_ins_1",
      name: "Scout One",
      role: "insurgent",
      combat: 3,
      endurance: 4,
      intelligence: 4,
      leadership: 2,
      diplomacy: 2,
      navigation: 3,
      traits: [
        {
          id: "tr_medic",
          label: "Field Medic",
          trigger: "turn_start",
          boostable: false,
          effects: [{ kind: "heal_operatives", scope: "same_stack", amount: 1 }],
        },
        {
          id: "tr_nav_passive",
          label: "Pilot Savant",
          trigger: "passive",
          boostable: false,
          effects: [{ kind: "modify_stat", stat: "navigation", delta: 1, appliesTo: "owner", duration: "passive" }],
        },
      ],
    },
    {
      id: "op_ins_2",
      name: "Scout Two",
      role: "insurgent",
      combat: 2,
      endurance: 1,
      intelligence: 2,
      leadership: 1,
      diplomacy: 1,
      navigation: 1,
    },
    {
      id: "op_heg_1",
      name: "Agent One",
      role: "hegemony",
      combat: 14,
      endurance: 6,
      intelligence: 3,
      leadership: 2,
      diplomacy: 1,
      navigation: 2,
    },
  ];

  const sovereigns: SovereignDef[] = [
    {
      id: "sov_01",
      name: "Regional Archon",
      provinceId: "prov_01",
      homePlanetId: "pln_01",
      homeEnvironId: "env_01",
      groundLeadership: 2,
      spaceLeadership: 2,
      combat: 3,
      endurance: 5,
      diplomacy: 3,
      sovereignConfig: {
        activationThreshold: 1,
        alignmentEligibility: ["insurgent", "hegemony"],
        localRecruitmentBonus: 1,
      },
    },
  ];

  const creatures: CreatureDef[] = [
    {
      id: "cr_01",
      name: "Vault Stalker",
      combat: 6,
      endurance: 5,
      attackStat: "combat",
      combatMode: "hand_to_hand",
      breakOff: "not_first_round",
      breakOffModifier: -1,
      attackDicePerRound: 2,
      defendersCanFightBack: true,
      selfWoundColumn: 0,
      strengthReducedByGroupStat: "navigation",
    },
    {
      id: "cr_never",
      name: "Relentless Predator",
      combat: 5,
      endurance: 4,
      attackStat: "combat",
      combatMode: "hand_to_hand",
      breakOff: "never",
    },
  ];

  const speciesProfiles: SpeciesProfileDef[] = [
    { id: "sp_01", name: "Local Militia", combat: 6, endurance: 4, combatMode: "hand_to_hand" },
  ];

  const objClass = { kind: "object" as const, countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null };
  const compClass = { kind: "companion" as const, countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null };
  const possessions: PossessionDef[] = [
    {
      id: "pos_scale_half",
      name: "Half Suppressor",
      classificationByProfile: { faq: objClass, as_printed: objClass },
      modes: [
        {
          id: "m_half",
          label: "Half",
          trigger: "on_character_combat",
          durability: { kind: "permanent" },
          effects: [{ kind: "scale_stat", target: "hostile_residents_combat", numerator: 1, denominator: 2, rounding: "down" }],
        },
      ],
    },
    {
      id: "pos_scale_third",
      name: "Third Suppressor",
      classificationByProfile: { faq: objClass, as_printed: objClass },
      modes: [
        {
          id: "m_third",
          label: "Third",
          trigger: "on_character_combat",
          durability: { kind: "permanent" },
          effects: [{ kind: "scale_stat", target: "hostile_residents_combat", numerator: 1, denominator: 3, rounding: "down" }],
        },
      ],
    },
    {
      id: "pos_cipher_key_matrix",
      name: "Cipher Key Matrix",
      classificationByProfile: { faq: objClass, as_printed: objClass },
      modes: [
        {
          id: "m_cipher",
          label: "Cipher",
          trigger: "passive",
          durability: { kind: "permanent" },
          effects: [{ kind: "modify_stat", stat: "intelligence", delta: 1, appliesTo: "owner", duration: "passive" }],
        },
      ],
    },
    {
      id: "pos_kestrel_hound",
      name: "Wild Tracker",
      classificationByProfile: { faq: compClass, as_printed: compClass },
      modes: [
        {
          id: "m_track",
          label: "Track",
          trigger: "on_search_attempt",
          when: { kind: "environ_type_in", types: ["wild", "fire"] },
          durability: { kind: "permanent" },
          effects: [{ kind: "modify_stat", stat: "search", delta: 1, appliesTo: "owner", duration: "phase" }],
        },
      ],
    },
  ];

  const missions: MissionDef[] = [
    {
      id: "mis_ins_e",
      code: "E",
      name: "Summon Sovereign",
      role: "insurgent",
      locationScope: "environ",
      minLetters: 1,
      maxLetters: 2,
      allowedForCamp: false,
      multiLetterBehavior: "bank_or_continue",
      assignPrerequisites: [],
      outcomesByLetterCount: {},
      bonusDrawFormula: { terms: [{ kind: "max_group_stat", stat: "diplomacy", coefficient: 1 }] },
      availableTiers: ["province"],
    },
    {
      id: "mis_ins_j",
      code: "J",
      name: "Orbital Rescue",
      role: "insurgent",
      locationScope: "orbit_prisoner",
      minLetters: 1,
      maxLetters: 1,
      allowedForCamp: false,
      multiLetterBehavior: "immediate_single",
      assignPrerequisites: [],
      outcomesByLetterCount: {},
      bonusDrawFormula: { terms: [{ kind: "evasion_plus_transport_offense" }] },
      availableTiers: ["province"],
    },
  ];

  const campaign: CampaignPack = {
    manifest: {
      id: "camp_test",
      name: "Test Campaign",
      version: "1.0.0",
      schemaVersion: "1.0.0",
      engineVersion: ">=0.1.0",
      license: "MIT",
      defaultPlayerRole: "insurgent",
      playableRoles: ["insurgent", "hegemony"],
      paths: {
        galaxy: "galaxy.json",
        factions: "factions.json",
        characters: "characters.json",
        units: "units.json",
        possessions: "possessions.json",
        missions: "missions.json",
        events: "events.json",
        scenarios: "scenarios/",
      },
    },
    galaxy: {
      systems,
      speciesProfiles,
      creatures,
      sentryFallbacks: { one: "cr_01", two: "cr_never" },
    },
    factions: { factions: [] },
    characters,
    sovereigns,
    units,
    possessions: { possessions, transports: [] },
    missions,
    events: [],
    scenarios: [scenario],
  };

  const baseHq = createInitialHqState({
    mode: "relocatable_extension",
    tier: "province",
  });
  const provinceState: ProvinceState = {
    clock: makeClock({ gameTurn: 6, phase: "control_checkpoint_victory", turnSlot: 2, activeRole: "hegemony" }),
    hqMode: "relocatable_extension",
    allowStationaryOrbitalInterception: true,
    spaceUnits: {},
    spaceOperatives: {},
    planets: {},
    economy: {
      forcePointsByRole: { insurgent: 0, hegemony: 0 },
      poolRemainingByTemplate: {},
      pendingOffMapReinforcements: [],
    },
    hq: {
      ...baseHq,
      locationEnvironId: "env_01",
      locationPlanetId: "pln_01",
      hqRevealed,
    },
    sovereigns: {},
  };

  const emptyMissionFlags = {
    blockEnemySearch: false,
    blockCreatures: false,
    blockBonusDraws: false,
    extraBonusDraws: 0,
    usedFirstIgnoreEventTagsByGroup: {},
  };

  const board: StarSystemBoardState = {
    turnLimit: 6,
    activeTurnPhase: "control_checkpoint_victory",
    planets: {
      pln_01: {
        id: "pln_01",
        controlState: "insurgent_controlled",
        loyalty: -2,
        coupMarker: false,
        pdbLevel: 0,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environIds: ["env_01"],
      },
      pln_02: {
        id: "pln_02",
        controlState: "hegemony_controlled",
        loyalty: -2,
        coupMarker: false,
        pdbLevel: 0,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environIds: ["env_02"],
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
        missionPhaseFlags: emptyMissionFlags,
      },
      env_02: {
        id: "env_02",
        planetId: "pln_02",
        hasInsurgentCamp: false,
        campUsableTurn: null,
        reactionEligible: false,
        reactionUsed: false,
        missionPhaseFlags: emptyMissionFlags,
      },
    },
    units: {
      u_heg_1: {
        id: "u_heg_1",
        templateId: "unit_heg_line",
        role: "hegemony",
        status: "on_map",
        environId: "env_02",
        originEnvironId: "env_02",
        revealed: true,
        movedThisSegment: false,
        reactedThisSegment: false,
      },
    },
    operatives: {
      op_ins_1: {
        id: "op_ins_1",
        role: "insurgent",
        lane: "mission_stack",
        environId: "env_01",
        wounds: 0,
        detected: false,
        actedThisTurn: false,
        disabledThisPhase: false,
        movedThisSegment: false,
        activeModifiers: [],
        transportId: null,
        guardedById: null,
      },
      op_heg_1: {
        id: "op_heg_1",
        role: "hegemony",
        lane: "prisoner",
        environId: "env_01",
        wounds: 0,
        detected: false,
        actedThisTurn: false,
        disabledThisPhase: false,
        movedThisSegment: false,
        activeModifiers: [],
        transportId: null,
        guardedById: "op_ins_1",
      },
    },
    transports: {},
    possessions: {},
    missionGroups: {},
    intelObjective: { insurgent: false, hegemony: false },
    startingOperativeCountByRole: { insurgent: 1, hegemony: 1 },
    queuedReinforcements: [],
    oncePerGameCreaturesUsed: [],
    itemRespondOptOutsByRole: { insurgent: [], hegemony: [] },
    outcome: null,
    allocators: {
      nextFrameSeq: 1,
      nextEntitySeq: 1,
      nextGrantSeq: 1,
      nextPromptSeq: 1,
      nextEventSeq: 1,
    },
    province: provinceState,
  };

  const state: GameState = {
    campaignId: campaign.manifest.id,
    scenarioId: scenario.id,
    revision: 1,
    turn: 6,
    phase: "control_checkpoint_victory",
    activeTurnRole: "hegemony",
    rng: createRng("0".repeat(32)),
    frameStack: [],
    activeDecisionWindow: null,
    pendingDecisions: [],
    secretBase: { locationId: null, revealed: false },
    actionLog: [],
    board,
  };

  const context: RuleContext = {
    campaign,
    ruleset: {
      config: scenario.ruleset,
      capabilities: {
        spaceMovement: true,
        spaceCombat: true,
        forcePointEconomy: true,
        secretBaseRelocation: true,
        provincialEvents: true,
        galacticAtrocity: false,
      },
      fingerprint: "test-fp",
    },
  };

  const catalog: PublicCatalog = {
    manifest: campaign.manifest,
    scenarioId: scenario.id,
    scenarioName: scenario.name,
    turnLimit: scenario.turnLimit,
    ruleset: scenario.ruleset,
    systems,
    speciesProfiles,
    creatures,
    factions: [],
    characters,
    sovereigns,
    units,
    missions,
    possessions,
    transports: [],
    victorySchedule: scenario.victorySchedule,
    victoryConditionAst: ast,
  };

  return { campaign, scenario, state, context, catalog };
}

test("W3A-5: Province victory AST sole authority, BigInt cancellation, and endedAt* fields", () => {
  const MAX_SAFE = Number.MAX_SAFE_INTEGER;
  const cancelAst = buildStandardAst({
    instantPredicates: [],
    endOfGameScoring: {
      id: "bigint_cancel",
      turnDeadline: 6,
      evaluationWindow: "end_of_game_turn",
      tieBreaker: "hegemony",
      deadlineScoreThreshold: { role: "insurgent", minScore: 2 },
      schedules: [
        {
          scoringRole: "insurgent",
          metric: "planets_in_control_state",
          subject: { kind: "all_planets" },
          controlStates: ["insurgent_controlled"],
          weight: MAX_SAFE,
        },
        {
          scoringRole: "insurgent",
          metric: "operatives_captured",
          subject: { kind: "role", role: "hegemony" },
          weight: 2,
        },
        {
          scoringRole: "insurgent",
          metric: "planets_at_loyalty",
          subject: { kind: "all_planets" },
          loyalty: -2,
          excludeControlStates: ["rebellion", "insurgent_controlled"],
          weight: -MAX_SAFE,
        },
      ],
    },
    terminalPrecedence: ["bigint_cancel"],
  });

  const { state, context } = makeMinimalProvinceFixture(cancelAst);
  // Exact BigInt VP: MAX_SAFE + 2 - MAX_SAFE === 2 (ignores divergent legacy victorySchedule = 999!)
  assert.equal(computeInsurgentVp(state, context), 2);
  const profile = politicsProfileProvider(state, {}, context);
  assert.equal(profile["insurgentVp"], 2);
  assert.equal(profile["vpThreshold"], 2);

  // Interphase routes through AST, populates endedAt* BEFORE phase = "game_over", and sets winningPredicateId
  const interphaseResult = runInterphase(state, context);
  assert.notEqual(interphaseResult.outcome, null);
  assert.equal(interphaseResult.outcome!.winner, "insurgent");
  assert.equal(interphaseResult.outcome!.insurgentVp, 2);
  assert.equal(interphaseResult.outcome!.vpThreshold, 2);
  assert.equal(interphaseResult.outcome!.winningPredicateId, "bigint_cancel");
  assert.equal(interphaseResult.outcome!.endedAtPhase, "control_checkpoint_victory");
  assert.equal(interphaseResult.outcome!.endedAtTurn, 6);
  assert.equal(interphaseResult.outcome!.endedAtTurnSlot, 2);
  assert.equal(interphaseResult.outcome!.endedAtActiveTurnRole, "hegemony");
  assert.equal(interphaseResult.state.phase, "game_over");
  assert.equal(interphaseResult.state.board!.province!.clock.phase, "game_over");

  // evaluateTurnLimitVictory also honors AST sole authority
  const tlOutcome = evaluateTurnLimitVictory(state, context);
  assert.equal(tlOutcome.winner, "insurgent");
  assert.equal(tlOutcome.winningPredicateId, "bigint_cancel");
});

test("W3A-5: hq_revealed checkpoint deferral, hq_revealed_status rejection, min_operatives_neutralized & 9-status military", () => {
  const ast = buildStandardAst();
  const { state, context } = makeMinimalProvinceFixture(ast, true);
  // Make insurgent control 0 planets so hq_revealed + 0 insurgent planets is satisfied
  const zeroInsState: GameState = {
    ...state,
    board: {
      ...state.board!,
      planets: {
        ...state.board!.planets,
        pln_01: { ...state.board!.planets["pln_01"]!, controlState: "hegemony_controlled" },
      },
      operatives: {
        ...state.board!.operatives,
        // Keep one Hegemony operative alive in transit so ins_all_heg_ops_out does NOT fire
        op_heg_2: {
          ...state.board!.operatives["op_heg_1"]!,
          id: "op_heg_2",
          lane: "in_transit",
          environId: null,
          guardedById: null,
        },
      },
    },
  };

  // Mid-turn immediate stabilization MUST NOT fire hq_revealed!
  const stabFrame: StabilizationFrame = {
    kind: "stabilization",
    frameId: "f_stab_1",
    pendingCustodyIds: [],
    pendingTransportReassignments: [],
    pendingStackOverflowEnvironIds: [],
    controlFixpointPending: false,
    instantVictoryCheckPending: true,
  };
  const services: HandlerServices = {
    context,
    profiles: {},
    modifiers: { forHook: () => [], all: [] },
  };
  const stabResult = stabilizationFrameHandler(zeroInsState, stabFrame, services, { kind: "enter" });
  assert.equal(stabResult.step.kind, "complete");
  assert.equal(evaluateInstantVictory(zeroInsState, context, "active_turn"), null);

  // Checkpoint window fires hq_revealed!
  const checkpointResult = runInterphase(zeroInsState, context);
  assert.equal(checkpointResult.outcome?.winner, "hegemony");
  assert.equal(checkpointResult.outcome?.winningPredicateId, "heg_hq_revealed_zero_ins");

  // Reject custom hq_revealed_status scoring under relocatable_extension
  const badAst = buildStandardAst({
    endOfGameScoring: {
      id: "bad_hq_score",
      turnDeadline: 6,
      evaluationWindow: "end_of_game_turn",
      tieBreaker: "hegemony",
      schedules: [
        {
          scoringRole: "hegemony",
          metric: "hq_revealed_status",
          subject: { kind: "all_planets" },
          weight: 5,
        },
      ],
    },
  });
  const snap: VictorySnapshot = {
    clock: makeClock(),
    planets: [],
    operatives: [],
    units: [],
    hq: { mode: "relocatable_extension", hqRevealed: true },
  };
  assert.throws(() => scoreVictoryConditionAst(snap, badAst), /relocatable_extension/);

  // min_operatives_neutralized: prisoner excluded from activeLiving; orbital/drift/transit included; retired substitutes counted
  assert.equal(
    evaluateProvincePredicate(
      {
        ...snap,
        operatives: [
          { role: "hegemony", lane: "prisoner" },
          { role: "hegemony", lane: "in_orbit" },
        ],
      },
      { kind: "min_operatives_neutralized", targetRole: "hegemony", count: "all" },
    ),
    false,
  );
  assert.equal(
    evaluateProvincePredicate(
      {
        ...snap,
        operatives: [{ role: "hegemony", lane: "prisoner" }],
        retiredSubstituteCountByRole: { hegemony: 1 },
      },
      { kind: "min_operatives_neutralized", targetRole: "hegemony", count: "all" },
    ),
    true,
  );

  // Duplicate planetIds in multi_named_planets_plus_others_controlled rejected
  assert.equal(
    evaluateProvincePredicate(
      {
        ...snap,
        planets: [
          { planetId: "pln_01", actualController: "insurgent", controlState: "insurgent_controlled", loyalty: -2 },
          { planetId: "pln_02", actualController: "insurgent", controlState: "insurgent_controlled", loyalty: -2 },
        ],
      },
      {
        kind: "multi_named_planets_plus_others_controlled",
        role: "insurgent",
        planetIds: ["pln_01", "pln_01"],
        otherCount: 1,
      },
    ),
    false,
  );

  // 9-status active_military_unit_count (7 active, pool + eliminated excluded)
  const nineStatusSnap: VictorySnapshot = {
    ...snap,
    units: [
      { role: "hegemony", status: "on_map" },
      { role: "hegemony", status: "in_orbit" },
      { role: "hegemony", status: "in_drift" },
      { role: "hegemony", status: "loaded_cargo" },
      { role: "hegemony", status: "in_transit" },
      { role: "hegemony", status: "withheld" },
      { role: "hegemony", status: "off_map_reserve" },
      { role: "hegemony", status: "pool" },
      { role: "hegemony", status: "eliminated" },
    ],
  };
  assert.equal(
    evaluateProvincePredicate(nineStatusSnap, {
      kind: "active_military_unit_count",
      role: "hegemony",
      op: "eq",
      count: 7,
    }),
    true,
  );
});

test("W3A-5: explainVictory (orbital/drift prisoners + AST + winningPredicateId) & explainHealing (orbit/drift parity)", () => {
  const ast = buildStandardAst();
  const { catalog } = makeMinimalProvinceFixture(ast);

  const view: ObservedState & Partial<ObservedStateV2> = {
    viewerRole: "insurgent",
    campaignId: catalog.manifest.id,
    scenarioId: catalog.scenarioId,
    revision: 1,
    turn: 4,
    phase: "active_healing",
    pendingDecisions: [],
    knownSecretBaseLocationId: null,
    secretBaseRevealed: false,
    actionCount: 0,
    planets: [
      {
        id: "pln_01",
        controlState: "insurgent_controlled",
        actualController: "insurgent",
        loyalty: -2, // excluded from unrest (+7 only, NOT +8!)
        coupMarker: false,
        pdbLevel: 0,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environs: [
          {
            id: "env_01",
            planetId: "pln_01",
            military: [],
            operatives: [],
            missionGroups: [],
            hasInsurgentCamp: false,
            reactionStatus: "not_eligible",
          },
        ],
      },
    ],
    orbits: {
      pln_01: {
        planetId: "pln_01",
        military: [],
        transports: [],
        missionGroups: [],
        operatives: [
          {
            id: "op_heg_orbit_pris",
            role: "hegemony",
            environId: null,
            lane: "prisoner",
            wounds: 0,
            detected: false,
            actedThisTurn: false,
            disabledThisPhase: false,
            ownedPossessionIds: null,
            possessionCount: null,
            transportId: null,
            guardedById: "op_ins_1",
          },
          {
            id: "op_ins_1",
            role: "insurgent",
            environId: null,
            lane: "mission_stack",
            wounds: 1,
            detected: false,
            actedThisTurn: false,
            disabledThisPhase: false,
            ownedPossessionIds: [],
            possessionCount: 0,
            transportId: null,
            guardedById: null,
          },
        ],
      },
    },
    driftStacks: [
      {
        id: "drift_1",
        systemId: "sys_01",
        role: "insurgent",
        driftState: "minor_drift",
        military: [],
        operatives: [
          {
            id: "op_heg_drift_pris",
            role: "hegemony",
            environId: null,
            lane: "prisoner",
            wounds: 0,
            detected: false,
            actedThisTurn: false,
            disabledThisPhase: false,
            ownedPossessionIds: null,
            possessionCount: null,
            transportId: null,
            guardedById: null,
          },
          {
            id: "op_ins_2",
            role: "insurgent",
            environId: null,
            lane: "mission_stack",
            wounds: 1,
            detected: false,
            actedThisTurn: false,
            disabledThisPhase: false,
            ownedPossessionIds: [],
            possessionCount: 0,
            transportId: null,
            guardedById: null,
          },
        ],
      },
    ],
    terminalOutcome: {
      winner: "insurgent",
      reason: "ast_deadline_vp",
      winningPredicateId: "ast_deadline_vp",
      finalVp: { insurgent: 11, hegemony: -11 },
    },
  };

  const vic = queries.explainVictory(view, catalog);
  assert.equal(vic.kind, "exact");
  // 1 insurgent_controlled (+7) + 2 prisoners in orbit & drift (+4) = 11; ignores legacy schedule (999)
  assert.equal(vic.value.insurgentVp, 11);
  assert.equal(vic.value.vpThreshold, 10);
  assert.equal(vic.value.winningPredicateId, "ast_deadline_vp");
  assert.deepEqual(vic.value.contributions, { worlds: 7, captives: 4, losses: 0, intelligence: 0 });

  // Orbital active healing: op_ins_1 has tr_medic (turn_start heal_operatives)
  const orbitHeal = queries.explainHealing(view, catalog, "op_ins_1");
  assert.equal(orbitHeal.kind, "exact");
  assert.equal(orbitHeal.value.eligibleForActiveHealing, true);
  assert.equal(orbitHeal.value.eligibleForNaturalHealing, true);

  // Drift operative without medic in same drift stack -> active healing false, natural true
  const driftHeal = queries.explainHealing(view, catalog, "op_ins_2");
  assert.equal(driftHeal.kind, "exact");
  assert.equal(driftHeal.value.eligibleForActiveHealing, false);
  assert.equal(driftHeal.value.eligibleForNaturalHealing, true);
});

test("W3A-5: Operative combat 8-combo creature odds, 36-pair capture, break-off, sovereigns, and BigInt differential", () => {
  const ast = buildStandardAst();
  const { catalog } = makeMinimalProvinceFixture(ast);

  const baseView: ObservedState & Partial<ObservedStateV2> = {
    viewerRole: "insurgent",
    campaignId: catalog.manifest.id,
    scenarioId: catalog.scenarioId,
    revision: 1,
    turn: 2,
    phase: "missions",
    pendingDecisions: [],
    knownSecretBaseLocationId: null,
    secretBaseRevealed: false,
    actionCount: 0,
    planets: [
      {
        id: "pln_01",
        controlState: "hegemony_controlled",
        actualController: "hegemony",
        loyalty: 0,
        coupMarker: false,
        pdbLevel: 0,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environs: [
          {
            id: "env_01",
            planetId: "pln_01",
            military: [],
            operatives: [
              {
                id: "op_ins_1",
                role: "insurgent",
                environId: "env_01",
                lane: "mission_stack",
                wounds: 0,
                detected: false,
                actedThisTurn: false,
                disabledThisPhase: false,
                statModifiers: [],
                ownedPossessionIds: ["pos_scale_half", "pos_scale_third"],
                possessionCount: 2,
                transportId: null,
                guardedById: null,
              },
              {
                id: "op_ins_2",
                role: "insurgent",
                environId: "env_01",
                lane: "mission_stack",
                wounds: 0,
                detected: false,
                actedThisTurn: false,
                disabledThisPhase: false,
                statModifiers: [],
                ownedPossessionIds: [],
                possessionCount: 0,
                transportId: null,
                guardedById: null,
              },
              {
                id: "op_heg_1",
                role: "hegemony",
                environId: "env_01",
                lane: "mission_stack",
                wounds: 0,
                detected: false,
                actedThisTurn: false,
                disabledThisPhase: false,
                statModifiers: [],
                ownedPossessionIds: [],
                possessionCount: 0,
                transportId: null,
                guardedById: null,
              },
            ],
            missionGroups: [],
            hasInsurgentCamp: false,
            reactionStatus: "not_eligible",
          },
        ],
      },
    ],
    sovereigns: [
      {
        sovereignId: "sov_01",
        provinceId: "prov_01",
        homePlanetId: "pln_01",
        activeRole: "insurgent",
        activated: true,
        capturedOrRemoved: false,
        assassinated: false,
        wounds: 0,
        environId: "env_01",
      },
    ],
  };

  // +11 Capture (op_heg_1 combat 14 vs op_ins_1 combat 3 -> diff +11, -2 capture -> col 7)
  // breakOffAttempt: "none" -> 20/36 = 5/9; breakOffAttempt: "all" -> 7/18
  const capNone = queries.previewOperativeCombatRound(baseView, catalog, {
    environId: "env_01",
    mode: "hand_to_hand",
    objective: "capture",
    activeDefenderIds: ["op_ins_1"],
    attackerIds: ["op_heg_1"],
    breakOffAttempt: "none",
  });
  assert.equal(capNone.kind, "exact");
  assert.deepEqual(capNone.value.captureMarkProbability, { numerator: 5, denominator: 9 });
  assert.deepEqual(capNone.value.captureProbability, { numerator: 5, denominator: 9 });

  const capAll = queries.previewOperativeCombatRound(baseView, catalog, {
    environId: "env_01",
    mode: "hand_to_hand",
    objective: "capture",
    activeDefenderIds: ["op_ins_1"],
    attackerIds: ["op_heg_1"],
    breakOffAttempt: "all",
  });
  assert.equal(capAll.kind, "exact");
  assert.deepEqual(capAll.value.captureMarkProbability, { numerator: 7, denominator: 18 });

  // Sole 1-endurance defender: captureMarkProbability = 5/9, realized captureProbability = 0/1
  const capFragile = queries.previewOperativeCombatRound(baseView, catalog, {
    environId: "env_01",
    mode: "hand_to_hand",
    objective: "capture",
    activeDefenderIds: ["op_ins_2"],
    attackerIds: ["op_heg_1"],
    breakOffAttempt: "none",
  });
  assert.equal(capFragile.kind, "exact");
  assert.deepEqual(capFragile.value.captureMarkProbability, { numerator: 5, denominator: 9 });
  assert.deepEqual(capFragile.value.captureProbability, { numerator: 0, denominator: 1 });

  // Creature 8-combo (2 attack dice + fight-back + selfWoundColumn 0) + breakOff policy gates
  const crRound1Break = queries.previewBreakOff(baseView, catalog, {
    environId: "env_01",
    attempt: "all",
    source: "creature",
    creatureId: "cr_01",
    activeDefenderIds: ["op_ins_1"],
    round: 1,
  });
  assert.deepEqual(crRound1Break, { kind: "unknown", reason: "not_applicable" });

  const crMissingRound = queries.previewBreakOff(baseView, catalog, {
    environId: "env_01",
    attempt: "all",
    source: "creature",
    creatureId: "cr_01",
    activeDefenderIds: ["op_ins_1"],
  });
  assert.deepEqual(crMissingRound, { kind: "unknown", reason: "incomplete_draft" });

  const crNever = queries.previewBreakOff(baseView, catalog, {
    environId: "env_01",
    attempt: "all",
    source: "creature",
    creatureId: "cr_never",
    activeDefenderIds: ["op_ins_1"],
    round: 2,
  });
  assert.deepEqual(crNever, { kind: "unknown", reason: "not_applicable" });

  // Round 2 creature with breakOffModifier -1 & strengthReducedByGroupStat "navigation" (3 + passive trait +1 = 4)
  // Creature combat 6 - 4 = 2 vs defender combat 3 -> diff -1 (col 3), active threshold 3 - 1 = 2
  const crRound2Break = queries.previewBreakOff(baseView, catalog, {
    environId: "env_01",
    attempt: "all",
    source: "creature",
    creatureId: "cr_01",
    activeDefenderIds: ["op_ins_1"],
    round: 2,
  });
  assert.equal(crRound2Break.kind, "exact");
  assert.equal(crRound2Break.value.activeThreshold, 2);

  // Creature round preview (2 attack dice + fight-back + selfWoundColumn = 1296 space)
  const crRound2 = queries.previewOperativeCombatRound(baseView, catalog, {
    environId: "env_01",
    mode: "hand_to_hand",
    objective: "kill",
    source: "creature",
    creatureId: "cr_01",
    activeDefenderIds: ["op_ins_1"],
    round: 2,
  });
  assert.equal(crRound2.kind, "exact");
  assert.equal(crRound2.value.breakdown.finalColumnOrTarget, "-1");
  assert.ok(crRound2.value.attackerWoundRange[1] >= 4); // includes self-wound column 0

  // Sovereign defender + normalizeProvinceActiveDefenders
  assert.deepEqual(
    normalizeProvinceActiveDefenders(["sov_01", "op_ins_1"], ["op_ins_1"], ["sov_01"]),
    ["op_ins_1", "sov_01"],
  );
  const sovPreview = queries.previewOperativeCombatRound(baseView, catalog, {
    environId: "env_01",
    mode: "hand_to_hand",
    objective: "kill",
    activeDefenderIds: ["sov_01"],
    attackerIds: ["op_heg_1"],
  });
  assert.equal(sovPreview.kind, "exact");
  assert.equal(sovPreview.value.breakdown.finalColumnOrTarget, ">=+11");

  // Exact BigInt resident scaling & manifest-order last-wins
  assert.equal(scaleResidentCombatBigInt(3, 3_002_399_751_580_333, 4_503_599_627_370_500, "down"), 1n);
  assert.equal(scaleResidentCombatBigInt(3, 3_002_399_751_580_331, 4_503_599_627_370_496, "up"), 3n);
  const resAB = queries.previewOperativeCombatRound(baseView, catalog, {
    environId: "env_01",
    mode: "hand_to_hand",
    objective: "kill",
    source: "hostile_residents",
    activeDefenderIds: ["op_ins_2"],
    declaredItemIds: ["pos_scale_half", "pos_scale_third"],
  });
  const resBA = queries.previewOperativeCombatRound(baseView, catalog, {
    environId: "env_01",
    mode: "hand_to_hand",
    objective: "kill",
    source: "hostile_residents",
    activeDefenderIds: ["op_ins_2"],
    declaredItemIds: ["pos_scale_third", "pos_scale_half"],
  });
  assert.equal(resAB.kind, "exact");
  assert.equal(resBA.kind, "exact");
  assert.equal(resAB.value.breakdown.finalColumnOrTarget, "0"); // 6 * 1/3 = 2 vs combat 2 -> diff 0
  assert.equal(resBA.value.breakdown.finalColumnOrTarget, "0");

  // Signed creature growth & BigInt cancellation
  assert.equal(
    computeEffectiveCreatureCombatBigInt(
      { combat: 1, growth: { fromRound: 1, everyRounds: 1, strength: -2, endurance: 0 } },
      1,
      0,
    ),
    0n,
  );
  const maxStatRes = resolveCreatureMaxGroupStat(
    "navigation",
    [
      {
        id: "op_ins_1",
        wounds: 0,
        characterDef: catalog.characters[0]!,
        statModifiers: [],
      },
    ],
    { tier: "province", role: "insurgent" },
  );
  assert.deepEqual(maxStatRes, { exact: true, maxStat: 4 });

  const cancelCombat = queries.previewOperativeCombatRound(baseView, catalog, {
    environId: "env_01",
    mode: "hand_to_hand",
    objective: "kill",
    activeDefenderIds: ["op_ins_1"],
    attackerComponents: [Number.MAX_SAFE_INTEGER, 2],
    defenderComponents: [Number.MAX_SAFE_INTEGER],
  });
  assert.equal(cancelCombat.kind, "exact");
  assert.equal(cancelCombat.value.breakdown.finalColumnOrTarget, "+2..+3");
});

test("W3A-5: Search odds (specialist, cipher matrix, interior override), Mission 3-regime odds, and all 11 Province queries", () => {
  const ast = buildStandardAst();
  const { catalog } = makeMinimalProvinceFixture(ast);
  const overrideCatalog: PublicCatalog = {
    ...catalog,
    ruleset: {
      ...catalog.ruleset,
      tableOverrides: { search: { "6-7:2-3": "Found" } },
    },
  };

  const searchView: ObservedState = {
    viewerRole: "insurgent",
    campaignId: catalog.manifest.id,
    scenarioId: catalog.scenarioId,
    revision: 1,
    turn: 2,
    phase: "missions",
    pendingDecisions: [],
    knownSecretBaseLocationId: null,
    secretBaseRevealed: false,
    actionCount: 0,
    turnContext: {
      turn: 2,
      turnLimit: 6,
      activeTurnRole: "insurgent",
      phase: "missions",
      intelObjective: { insurgent: false, hegemony: false },
    },
    planets: [
      {
        id: "pln_01",
        controlState: "hegemony_controlled",
        actualController: "hegemony",
        loyalty: 0,
        coupMarker: false,
        pdbLevel: 0,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environs: [
          {
            id: "env_01",
            planetId: "pln_01",
            military: [
              { kind: "concealed_stack", environId: "env_01", role: "hegemony", count: 1 },
            ],
            operatives: [
              {
                id: "op_ins_1",
                role: "insurgent",
                environId: "env_01",
                lane: "mission_stack",
                wounds: 0,
                detected: false,
                actedThisTurn: false,
                disabledThisPhase: false,
                ownedPossessionIds: ["pos_cipher_key_matrix"],
                possessionCount: 1,
                transportId: null,
                guardedById: null,
              },
            ],
            missionGroups: [],
            hasInsurgentCamp: false,
            reactionStatus: "not_eligible",
          },
        ],
      },
    ],
  };

  // Non-monotone interior override: concealed strength in [1..5] vs hiding 5 (or 6 with cipher matrix)
  const boundedSearch = queries.previewSearchOdds(searchView, overrideCatalog, {
    environId: "env_01",
    searchType: "military",
    searcherIds: [],
    declaredItemIds: ["pos_cipher_key_matrix"], // int 4+1=5 + size 2 - 1 = hiding 6!
  });
  assert.equal(boundedSearch.kind, "bounded");
  // Interior strength 2-3 hits "6-7:2-3": "Found" -> upper 1/1 (consumesRng: false)
  assert.deepEqual(boundedSearch.upper.foundProbability, { numerator: 1, denominator: 1 });
  assert.equal(boundedSearch.upper.consumesRng, false);

  // Without override: 1 concealed unit with max strength 5 vs hiding 6 -> upper 1/6 (NOT 0/6!)
  const normalSearch = queries.previewSearchOdds(searchView, catalog, {
    environId: "env_01",
    searchType: "military",
    searcherIds: [],
    declaredItemIds: ["pos_cipher_key_matrix"],
  });
  assert.equal(normalSearch.kind, "bounded");
  assert.deepEqual(normalSearch.upper.foundProbability, { numerator: 1, denominator: 6 });

  // Mission helpers + 3-regime reshuffle-aware BigInt card odds
  assert.equal(resolveEffectiveMissionMinLetters({ code: "E", minLetters: 1 }, 0), 2);
  assert.equal(resolveEffectiveMissionMinLetters({ code: "E", minLetters: 1 }, -1), 1);
  assert.equal(
    resolveEffectiveMissionBonusDraws({
      formula: { terms: [{ kind: "constant", value: -2 }] },
      ctx: { role: "insurgent", isCamp: false, groupSize: 1, loyalty: 0, coupRating: null, maxGroupStat: () => 0 },
      bonusDrawDelta: 5,
    }),
    3,
  );
  // Regime 2 exact vectors: (1,0)+(1,1) -> 1/2, (30,1)+(0,0) ord=1,bonus=30,k=2 -> 1/30
  assert.deepEqual(
    computeReshuffleAwareMissionOdds({
      drawPileSize: 1,
      drawPileHits: 0,
      discardPileSize: 1,
      discardPileHits: 1,
      ordinaryDraws: 1,
      bonusDraws: 1,
      minLetters: 1,
    }),
    { numerator: 1, denominator: 2 },
  );
  assert.deepEqual(
    computeReshuffleAwareMissionOdds({
      drawPileSize: 30,
      drawPileHits: 1,
      discardPileSize: 0,
      discardPileHits: 0,
      ordinaryDraws: 1,
      bonusDraws: 30,
      minLetters: 2,
    }),
    { numerator: 1, denominator: 30 },
  );

  // Orbital previewMissionSummary without synthetic Environ (baseDraws = 0)
  const orbitalMission = queries.previewMissionSummary(searchView, catalog, {
    planetId: "pln_01",
    missionCode: "J",
    memberIds: ["op_ins_1"],
    evasion: 4,
    transportOffense: 2,
    deckComposition: { drawPileSize: 10, drawPileHits: 2, discardPileSize: 0, discardPileHits: 0 },
  });
  assert.equal(orbitalMission.kind, "exact");
  assert.equal(orbitalMission.value.bonusDraws, 6);
  assert.ok(orbitalMission.value.breakdown.baseLabel.startsWith("0 base draw(s)"));

  // All 11 Tier 2 / Province view-bound queries
  assert.equal(
    previewHyperjump({
      systems: catalog.systems,
      fromSystemId: "sys_01",
      toSystemId: "sys_02",
      stackNavigationRatings: [3],
    }).kind,
    "exact",
  );
  assert.equal(
    previewOrbitalInterception({
      kind: "entry_exit",
      allowStationaryOrbitalInterception: true,
      eligibleInterceptorUnitIds: ["u_1"],
      totalInterceptorStrength: 4,
      targetStackStrength: 3,
      alreadyActiveInterceptionStack: false,
    }).kind,
    "exact",
  );
  assert.equal(
    previewSpaceCombat({
      attackerSpaceStrength: 6,
      defenderSpaceStrength: 3,
      attackerSpaceLeadership: 1,
      defenderSpaceLeadership: 0,
    }).kind,
    "exact",
  );
  assert.equal(previewRakingFire({ pdbLevel: 1, targetStrength: 4 }).kind, "exact");
  assert.equal(
    previewOrbitalLanding({ landingUnitIds: ["u_1", "u_2"], opposingOrbitalBlockerCount: 1 }).kind,
    "exact",
  );
  assert.equal(
    previewDeterminedAssault({
      declarerRole: "insurgent",
      attackerRole: "insurgent",
      attackingUnitStrengths: [4, 5],
      defenderStrength: 4,
      targetIsPdb: false,
    }).kind,
    "exact",
  );
  assert.equal(
    previewDominoCascade({
      family: "insurgent_control_acquired",
      sourcePlanetId: "pln_01",
      direction: "toward_insurgent",
      planets: [
        { planetId: "pln_01", systemId: "sys_01", loyalty: -2, controlState: "insurgent_controlled", isProvincialCapital: false, starFaringPopulations: ["pop_a"] },
        { planetId: "pln_02", systemId: "sys_02", loyalty: 0, controlState: "hegemony_controlled", isProvincialCapital: false, starFaringPopulations: ["pop_a"] },
      ],
      populationHomeworlds: {},
    }).kind,
    "exact",
  );
  assert.equal(
    previewRepairCheck({
      itemKind: "transport",
      damaged: true,
      nonRepairable: false,
      repairerNavigation: 3,
      repairerIntelligence: 2,
      repairerIsElite: false,
    }).kind,
    "exact",
  );
  assert.equal(
    previewHqRelocation({
      viewerRole: "insurgent",
      hqMode: "relocatable_extension",
      tier: "province",
      hqDestroyed: false,
      alreadyInTransit: false,
      isStartOfInsurgentCharacterMovement: true,
      cooldownRemainingPlayerTurns: 0,
      insurgentPrivateBalance: 10,
      destinationEligible: true,
      hasEligibleOwnerTransport: true,
    }).kind,
    "exact",
  );
  // previewHqDisclosure: suppresses Hegemony relocation inference & honors courierOutcome
  assert.deepEqual(
    previewHqDisclosure({
      viewerRole: "hegemony",
      hqMode: "relocatable_extension",
      wasPreviouslyRevealed: true,
      kind: "relocation",
      departureOutcome: { kind: "undetected" },
      courierOutcome: "undamaged",
      destinationRecheckPassed: true,
    }),
    { kind: "unknown", reason: "unrevealed_target_state" },
  );
  const hqDisc = previewHqDisclosure({
    viewerRole: "insurgent",
    hqMode: "relocatable_extension",
    wasPreviouslyRevealed: true,
    kind: "relocation",
    departureOutcome: { kind: "undetected" },
    courierOutcome: "damaged",
    destinationRecheckPassed: true,
  });
  assert.equal(hqDisc.kind, "exact");
  assert.equal(hqDisc.value.resultingHqRevealed, true);

  // previewHqSweep: shared lookupSearchCell tableOverrides + non-monotone interior override extrema
  const sweep = previewHqSweep({
    environId: "env_01",
    isPubliclyHqEligible: true,
    environHidingCapacity: 4,
    environSearchModifier: 0,
    rawSearchStrength: 1,
    possibleSearchStrengths: [1, 3, 5],
    mode: "military",
    tableOverrides: { search: { "6-7:2-3": "Found" } },
  });
  assert.equal(sweep.kind, "bounded");
  assert.deepEqual(sweep.upper.foundProbabilityIfPresent, { numerator: 1, denominator: 1 });
  assert.equal(sweep.upper.consumesRng, false);
});
