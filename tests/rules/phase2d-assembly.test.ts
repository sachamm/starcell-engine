import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import type { CampaignPack, GalacticEventDef } from "../../engine/core/campaign.js";
import {
  DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
  type RulesetConfig,
} from "../../engine/core/config.js";
import {
  ALL_DECISION_KINDS,
  TIER1_DECISION_KINDS,
  TIER2_DECISION_KINDS,
  TIER3_DECISION_KINDS,
} from "../../engine/core/decisions.js";
import { projectPromptContext } from "../../engine/core/projection/prompts.js";
import { createRng } from "../../engine/core/rng.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { validateCampaignPack } from "../../engine/loader/validate.js";
import {
  compileRuleset,
  createStarSystemGameState,
  createStarSystemKernel,
  createStarSystemSession,
  galacticRules,
  hqRules,
  provinceRules,
  RulesCompilationError,
  variantRules,
} from "../../engine/rules/index.js";
import { evaluateCondition } from "../../engine/rules/effects/conditions.js";
import { executeEffects } from "../../engine/rules/effects/interpreter.js";
import {
  advanceGalacticSubPhase,
  applyActiveGalacticEventsForPhase,
  applyGalacticAction,
  buildGalacticPrompt,
  evaluateGalacticCondition,
  executeGalacticEventEffects,
  normalizeGalacticTargetPhase,
  resolveGalacticEventStage,
  runHegemonyCheckpoint,
  validateGalacticAction,
  type GalacticState,
} from "../../engine/rules/galactic/index.js";
import * as rulesQueries from "../../engine/rules/queries/index.js";
import {
  buildEventOptionsForState,
  buildInitialGalacticStateFromCampaign,
  buildSetupDeployUnitPlacements,
  runGalacticSingleSeed,
  runProvinceSingleSeed,
  runTierSmoke,
} from "../../scripts/smoke-tiers.js";
import {
  createTestCampaign,
  createTestGameState,
  createTestRuleContext,
} from "./effects/test-helpers.js";

// ============================================================================
// 1. Unified 84 DecisionKinds & 34 Pure Queries
// ============================================================================

test("Phase 2D: ALL_DECISION_KINDS unifies 39 T1 + 27 T2 + 18 T3 = 84 kinds and exports via rules/index", () => {
  assert.equal(TIER1_DECISION_KINDS.length, 39);
  assert.equal(TIER2_DECISION_KINDS.length, 27);
  assert.equal(TIER3_DECISION_KINDS.length, 18);
  assert.equal(ALL_DECISION_KINDS.length, 84);
  assert.equal(new Set(ALL_DECISION_KINDS).size, 84);

  assert.equal(provinceRules.TIER2_DECISION_KINDS.length, 27);
  assert.equal(galacticRules.GALACTIC_DECISION_KINDS.length, 18);
  assert.equal(hqRules.HQ_DECISION_KINDS.length, 3);
  assert.equal(variantRules.ALL_VARIANT_IDS.length, 19);
});

test("Phase 2D: engine/rules/queries/index.ts exports all 34 pure queries (18 T1 + 11 T2 + 5 T3)", () => {
  assert.equal(rulesQueries.TIER1_QUERY_NAMES.length, 18);
  assert.equal(rulesQueries.TIER2_QUERY_NAMES.length, 11);
  assert.equal(rulesQueries.GALACTIC_QUERY_NAMES.length, 5);
  assert.equal(rulesQueries.ALL_QUERY_NAMES.length, 34);
  assert.equal(new Set(rulesQueries.ALL_QUERY_NAMES).size, 34);

  const exported = rulesQueries as unknown as Record<string, unknown>;
  for (const name of rulesQueries.ALL_QUERY_NAMES) {
    assert.equal(
      typeof exported[name],
      "function",
      `Expected query "${name}" to be exported as a function from engine/rules/queries/index.ts`,
    );
  }
});

// ============================================================================
// 2. compileRuleset across all 3 tiers + resolveVariants integration
// ============================================================================

test("Phase 2D: compileRuleset supports star_system, province, and galactic tiers with variants & hqMode", () => {
  const t1 = compileRuleset(DEFAULT_STAR_SYSTEM_RULESET_CONFIG);
  assert.equal(t1.hqMode, "disabled");
  assert.equal(t1.capabilities.spaceMovement, false);
  assert.equal(t1.variants.profile, "standard");
  assert.equal(t1.variants.valid, true);

  const t2Config: RulesetConfig = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tier: "province",
    hqMode: "relocatable_extension",
    variantProfile: "standard",
    variantFlags: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
      alternateControlConversion: true,
    },
  };
  const t2 = compileRuleset(t2Config);
  assert.equal(t2.hqMode, "relocatable_extension");
  assert.equal(t2.capabilities.spaceMovement, true);
  assert.equal(t2.capabilities.spaceCombat, true);
  assert.equal(t2.capabilities.forcePointEconomy, true);
  assert.equal(t2.capabilities.secretBaseRelocation, true);
  assert.equal(t2.capabilities.galacticAtrocity, false);
  assert.equal(t2.variants.activeIds.includes("VAR-OB-02"), true);

  for (const variantProfile of ["optional_balance", "extended_overhaul"] as const) {
    const compiled = compileRuleset({ ...t2Config, variantProfile });
    assert.equal(compiled.variants.profile, variantProfile);
    assert.ok(!compiled.variants.activeIds.includes("VAR-EO-12"));
    assert.ok(variantProfile === "optional_balance" ? compiled.config.variantFlags.rebellionPropagationEligibility :
      compiled.config.variantFlags.expandedSovereignActivationAndPolitics);
  }

  const t3Config: RulesetConfig = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tier: "galactic",
    variantProfile: "extended_overhaul",
  };
  const t3 = compileRuleset(t3Config);
  assert.equal(t3.hqMode, "fixed_baseline");
  assert.equal(t3.capabilities.galacticAtrocity, true);
  assert.equal(t3.capabilities.provincialEvents, true);
  assert.equal(t3.variants.activeIds.includes("VAR-EO-14"), true);

  // Unified battles and stationary interception can be enabled together.
  const unifiedWithStationaryConfig: RulesetConfig = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tier: "province",
    allowStationaryOrbitalInterception: true,
    variantFlags: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
      unifiedOrbitalBattlesAndPdbParticipation: true,
    },
  };
  const unifiedWithStationary = compileRuleset(unifiedWithStationaryConfig).variants;
  assert.equal(unifiedWithStationary.activeIds.includes("VAR-EO-08"), true);
  assert.equal(unifiedWithStationary.suppressions["useUnifiedOrbitalBattle"], true);
  for (const [flag, id] of [
    ["persistInspectedMobileVisibility", "VAR-OB-01"],
    ["largeBattleCasualtyScaling", "VAR-EO-02"],
    ["unitDependentSquadGeneration", "VAR-EO-03"],
    ["alternateLandingBlockadeEligibility", "VAR-EO-06"],
    ["shipOffenseInDefensiveEncounters", "VAR-EO-07"],
  ] as const) {
    const compiled = compileRuleset({ ...t2Config, variantFlags: { ...t2Config.variantFlags, [flag]: true } });
    assert.ok(compiled.variants.activeIds.includes(id));
  }
  for (const flag of ["rebellionPropagationEligibility", "permanentOperativeEliminationWithCappedSubs",
    "diceBasedMissionResolution", "expandedMissionEventsAndAbortShield", "alternateHomeworldPropagation",
    "expandedSovereignActivationAndPolitics", "actionResolutionMode"]) {
    assert.doesNotThrow(() => compileRuleset({ ...t2Config, variantFlags: {
      ...t2Config.variantFlags, [flag]: flag === "actionResolutionMode" ? "dice_table" : true,
    } }));
  }

  for (const flag of ["restrictEmergencyCrossProvinceMove", "disableExposedHqInstantDefeat",
    "revisedSecretsAndEvents", "revisedAtrocityTargetingAndDestruction", "graduatedEndgameWithoutInstantVictory"]) {
    assert.throws(() => compileRuleset({ ...t2Config, variantFlags: { ...t2Config.variantFlags, [flag]: true } }),
      (err: unknown) => err instanceof RulesCompilationError && err.message.includes("TIER_INAPPLICABLE"));
  }
  for (const capability of ["provincialEvents", "galacticAtrocity"]) {
    assert.throws(() => compileRuleset({ ...t2Config, capabilities: { [capability]: true } }),
      (err: unknown) => err instanceof RulesCompilationError && err.code === "UNSUPPORTED_CAPABILITY");
  }

  // VAR-EO-12 is Galactic-only and must be rejected on Province
  const varEo12Config: RulesetConfig = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tier: "province",
    variantFlags: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
      distributedMilitiaRecruitment: true,
    },
  };
  assert.equal(variantRules.resolveVariants(varEo12Config).valid, false);
  assert.equal(
    variantRules.resolveVariants(varEo12Config).diagnostics.some((d) => d.code === "TIER_INAPPLICABLE"),
    true,
  );
  assert.throws(
    () => compileRuleset(varEo12Config),
    (err: unknown) => err instanceof RulesCompilationError && err.code === "INVALID_VARIANT_CONFIGURATION" && err.message.includes("TIER_INAPPLICABLE"),
  );
});

// ============================================================================
// 3. Galactic Event targetPhase Alias Normalization
// ============================================================================

function createSyntheticGalacticState(events: readonly GalacticEventDef[]): GalacticState {
  const catalog: Record<string, GalacticEventDef> = {};
  for (const ev of events) {
    catalog[ev.id] = ev;
  }
  return {
    turn: 2,
    turnLimit: 6,
    turnSlot: 1,
    playerTurnOrdinal: 5,
    activeRole: "hegemony",
    setupStage: "complete",
    stage: "galactic_event",
    subPhase: "start",
    resourceAdminSubStage: "taxation",
    upkeepCompletedThisTurn: false,
    purchaseCompletedByRole: { hegemony: false, insurgent: false },
    pdbPostureCompletedByRole: { hegemony: false, insurgent: false },
    ruleset: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "galactic" },
    resourceCaps: { hegemony: 99, insurgent: 199 },
    resources: { hegemony: 10, insurgent: 10 },
    provinces: {
      prov_1: {
        id: "prov_1",
        name: "Alpha Province",
        capitalPlanetId: "planet_01",
        taxScheduleSlot: 1,
        adjacentProvinceIds: [],
        capitalLost: false,
        lastTaxedTurn: null,
      },
    },
    systems: {
      sys_1: {
        id: "sys_1",
        provinceId: "prov_1",
        hqForbidden: false,
        planetIds: ["planet_01"],
      },
    },
    planets: {
      planet_01: {
        id: "planet_01",
        systemId: "sys_1",
        provinceId: "prov_1",
        loyalty: 1,
        initialLoyalty: 1,
        controlState: "hegemony_controlled",
        actualController: "hegemony",
        politicalState: "active",
        pdbLevel: 1,
        pdbStatus: "up",
        pdbUpkeepCost: 2,
        taxValue: 2,
        isProvincialCapital: true,
        isFirstProvinceCapital: true,
        isCentralGovernmentSeat: false,
        isStarFaringHomeworld: false,
        secretEligible: true,
        suppressedUntilTurn: null,
        environIds: ["env_01"],
      },
    },
    environs: {
      env_01: {
        id: "env_01",
        planetId: "planet_01",
        environType: "urban",
        size: 3,
        isHqEligible: false,
        devastated: false,
        suppressed: false,
      },
    },
    unitTemplates: {},
    unitPool: {},
    units: {},
    operatives: {
      op_ins_active: {
        id: "op_ins_active",
        role: "insurgent",
        planetId: "planet_01",
        environId: "env_01",
        lane: "mission_stack",
        detected: false,
        disabled: false,
        guardedByOperativeId: null,
        wounds: 0,
        maxEndurance: 3,
        intelligence: 2,
        spaceLeadership: 1,
        navigation: 1,
        disturbedThisTurn: false,
        questioningPrisonerId: null,
        suspendedQuestioningHealingPending: false,
      },
      op_heg_active: {
        id: "op_heg_active",
        role: "hegemony",
        planetId: "planet_01",
        environId: "env_01",
        lane: "mission_stack",
        detected: false,
        disabled: false,
        guardedByOperativeId: null,
        wounds: 0,
        maxEndurance: 3,
        intelligence: 2,
        spaceLeadership: 1,
        navigation: 1,
        disturbedThisTurn: false,
        questioningPrisonerId: null,
        suspendedQuestioningHealingPending: false,
      },
      op_ins_prisoner: {
        id: "op_ins_prisoner",
        role: "insurgent",
        planetId: "planet_01",
        environId: "env_01",
        lane: "prisoner",
        detected: false,
        disabled: false,
        guardedByOperativeId: null,
        wounds: 0,
        maxEndurance: 3,
        intelligence: 2,
        spaceLeadership: 1,
        navigation: 1,
        disturbedThisTurn: false,
        questioningPrisonerId: null,
        suspendedQuestioningHealingPending: false,
      },
    },
    galacticEvents: {
      catalog,
      drawPile: events.map((e) => e.id),
      activeEvents: [],
      resolvedEventIds: [],
    },
    strategicAssignments: {
      catalog: {},
      queueOrder: [],
      nextIndex: 0,
      activeCardId: null,
      restrictionsLifted: true,
      reconstructionCount: 0,
      insurgentPeekedCardId: null,
      emergencyMoveUsedThisTurn: false,
    },
    planetarySecretCatalog: {},
    planetarySecrets: {},
    hq: {
      mode: "fixed_baseline",
      locationPlanetId: "planet_01",
      locationEnvironId: "env_01",
      inTransitDestinationPlanetId: null,
      inTransitDestinationEnvironId: null,
      revealed: false,
      disclosedOnTurn: null,
      destroyed: false,
      intelGainCount: 0,
      excludedPlanetFacts: [],
      cooldownRemainingPlayerTurns: 0,
      resourcePurchasesPermanentlyProhibited: false,
    },
    atrocityOpportunity: {
      active: false,
      triggerRole: null,
      planetId: null,
      environId: null,
      usedThisOpportunity: false,
    },
    atrocityHistory: [],
    questProgress: { completedQuestIds: [], flags: {} },
    intelMissionVpByRole: { hegemony: 0, insurgent: 0 },
    pendingArchiveTrapPlanetId: null,
    pendingIntelRewardRole: null,
    pendingResourceTheft: null,
    pendingQuestioningResolution: null,
    pendingOrbitalStrike: null,
    pendingSpecialQuest: null,
    populationHomeworldPlanetIds: [],
    rng: createRng(42),
    outcome: null,
    checkpointLog: [],
    presentationBeats: [],
    nextBeatSeq: 1,
    nextUnitSeq: 1,
  };
}

test("Phase 2D: Galactic Event targetPhase aliases normalize and fire reliably for non-immediate events", () => {
  assert.equal(normalizeGalacticTargetPhase("resource_admin"), "resource_administration");
  assert.equal(normalizeGalacticTargetPhase("resource_administration"), "resource_administration");
  assert.equal(normalizeGalacticTargetPhase("galactic_events"), "galactic_event");
  assert.equal(normalizeGalacticTargetPhase("galactic_event"), "galactic_event");
  assert.equal(normalizeGalacticTargetPhase("interplanetary_move"), "movement");
  assert.equal(normalizeGalacticTargetPhase("movement_start"), "movement");
  assert.equal(normalizeGalacticTargetPhase("movement"), "movement");
  assert.equal(normalizeGalacticTargetPhase("missions"), "missions");
  assert.equal(normalizeGalacticTargetPhase("opposing_search"), "opposing_search");
  assert.equal(normalizeGalacticTargetPhase("strategic_assignment"), "strategic_assignment");

  // Non-immediate event authored with alias "resource_admin" must fire on entering resource_administration
  const resourceAdminAliasEvent: GalacticEventDef = {
    id: "gev_syn_res_alias",
    name: "Synthetic Supply Windfall",
    duration: "until_game_turn_end",
    visibility: "public",
    targetPhase: "resource_admin",
    effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 5 }],
  };
  const s0 = createSyntheticGalacticState([resourceAdminAliasEvent]);
  const s1 = resolveGalacticEventStage(s0);
  assert.equal(s1.state.stage, "resource_administration");
  assert.equal(s1.state.resources.hegemony, 15);

  // Non-immediate event authored with alias "interplanetary_move" must fire on advancing subPhase to "movement"
  const moveAliasEvent: GalacticEventDef = {
    id: "gev_syn_move_alias",
    name: "Synthetic Transit Tax",
    duration: "until_game_turn_end",
    visibility: "public",
    targetPhase: "interplanetary_move",
    effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 3 }],
  };
  const m0: GalacticState = {
    ...createSyntheticGalacticState([moveAliasEvent]),
    stage: "pt1_insurgent",
    activeRole: "insurgent",
    galacticEvents: {
      catalog: { [moveAliasEvent.id]: moveAliasEvent },
      drawPile: [],
      activeEvents: [
        {
          eventId: moveAliasEvent.id,
          name: moveAliasEvent.name,
          duration: "until_game_turn_end",
          drawnOnTurn: 2,
          targetPhase: "interplanetary_move",
        },
      ],
      resolvedEventIds: [],
    },
  };
  const m1 = advanceGalacticSubPhase(m0, "movement");
  assert.equal(m1.state.resources.insurgent, 13);

  // Event authored with "galactic_events" alias fires on "galactic_event"
  const galAliasEvent: GalacticEventDef = {
    id: "gev_syn_gal_alias",
    name: "Synthetic Galactic Levy",
    duration: "until_game_turn_end",
    visibility: "public",
    targetPhase: "galactic_events",
    effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 2 }],
  };
  const g0: GalacticState = {
    ...createSyntheticGalacticState([galAliasEvent]),
    galacticEvents: {
      catalog: { [galAliasEvent.id]: galAliasEvent },
      drawPile: [],
      activeEvents: [
        {
          eventId: galAliasEvent.id,
          name: galAliasEvent.name,
          duration: "until_game_turn_end",
          drawnOnTurn: 2,
          targetPhase: "galactic_events",
        },
      ],
      resolvedEventIds: [],
    },
  };
  const g1 = applyActiveGalacticEventsForPhase(g0, "galactic_event");
  assert.equal(g1.state.resources.hegemony, 12);
});

// ============================================================================
// 4. Three New Declarative Mission DSL Primitives (Schema + Execution)
// ============================================================================

test("Phase 2D: schema validation (positive & negative) for enemy_prisoner_present, summon_sovereign, adjust_resource", () => {
  const loaded = loadCampaignPackFromDir(path.resolve(process.cwd(), "examples", "minimal-sandbox"));
  assert.equal(loaded.ok, true, loaded.ok ? "" : loaded.errors.join("\n"));
  const base = loaded.value;
  const mission0 = base.missions[0]!;

  // Positive case: all 3 new primitives in a valid Schema 0.2.0 campaign
  const validPackInput = {
    manifest: { ...base.manifest, schemaVersion: "0.2.0" },
    galaxy: base.galaxy,
    factions: base.factions,
    characters: { characters: base.characters },
    units: { units: base.units },
    missions: {
      missions: [
        ...base.missions.slice(1),
        {
          ...mission0,
          assignPrerequisites: [{ kind: "enemy_prisoner_present", scope: "environ" }],
          outcomesByLetterCount: {
            ...mission0.outcomesByLetterCount,
            "1": [
              { kind: "summon_sovereign" },
              {
                kind: "adjust_resource",
                target: "opponent",
                currency: "resources",
                delta: -4,
              },
            ],
          },
        },
      ],
    },
    events: { actionCards: base.events },
    possessions: base.possessions,
    scenarios: { scenarios: base.scenarios },
  };
  const okRes = validateCampaignPack(validPackInput);
  assert.equal(okRes.ok, true, okRes.ok ? "" : okRes.errors.join("\n"));

  // Negative case 1: invalid scope on enemy_prisoner_present
  const badCond = {
    ...validPackInput,
    missions: {
      missions: [
        ...base.missions.slice(1),
        {
          ...mission0,
          assignPrerequisites: [{ kind: "enemy_prisoner_present", scope: "galaxy" }],
        },
      ],
    },
  };
  assert.equal(validateCampaignPack(badCond).ok, false);

  // Negative case 2: extra property on summon_sovereign
  const badSov = {
    ...validPackInput,
    missions: {
      missions: [
        ...base.missions.slice(1),
        {
          ...mission0,
          outcomesByLetterCount: {
            ...mission0.outcomesByLetterCount,
            "1": [{ kind: "summon_sovereign", extra: true }],
          },
        },
      ],
    },
  };
  assert.equal(validateCampaignPack(badSov).ok, false);

  // Negative case 3: invalid currency / non-integer delta on adjust_resource
  const badRes = {
    ...validPackInput,
    missions: {
      missions: [
        ...base.missions.slice(1),
        {
          ...mission0,
          outcomesByLetterCount: {
            ...mission0.outcomesByLetterCount,
            "1": [{ kind: "adjust_resource", target: "actor", currency: "credits", delta: 1.5 }],
          },
        },
      ],
    },
  };
  assert.equal(validateCampaignPack(badRes).ok, false);
});

test("Phase 2D: execution tests for enemy_prisoner_present, summon_sovereign, adjust_resource (effects + galactic)", () => {
  const ruleContext = createTestRuleContext();
  const baseState = createTestGameState();
  const board = baseState.board!;

  // Mark an insurgent operative as a prisoner in env_01
  const stateWithPrisoner = {
    ...baseState,
    board: {
      ...board,
      operatives: {
        ...board.operatives,
        op_ins_1: {
          ...board.operatives["op_ins_1"]!,
          lane: "prisoner" as const,
          environId: "env_01",
        },
      },
    },
  };

  // enemy_prisoner_present: true for hegemony, false for insurgent
  assert.equal(
    evaluateCondition(
      { kind: "enemy_prisoner_present", scope: "environ" },
      stateWithPrisoner,
      { ruleContext, actorRole: "hegemony", environId: "env_01", planetId: "planet_01" },
    ),
    true,
  );
  assert.equal(
    evaluateCondition(
      { kind: "enemy_prisoner_present", scope: "planet" },
      stateWithPrisoner,
      { ruleContext, actorRole: "insurgent", environId: "env_01", planetId: "planet_01" },
    ),
    false,
  );

  // Galactic condition parity (including missing planetId returning false)
  const galState = createSyntheticGalacticState([]);
  assert.equal(
    evaluateGalacticCondition(
      galState,
      { kind: "enemy_prisoner_present", scope: "environ" },
      { actorRole: "hegemony", environId: "env_01", planetId: "planet_01" },
    ),
    true,
  );
  assert.equal(
    evaluateGalacticCondition(
      galState,
      { kind: "enemy_prisoner_present", scope: "planet" },
      { actorRole: "hegemony" },
    ),
    false,
  );
  assert.equal(
    evaluateGalacticCondition(
      galState,
      { kind: "enemy_prisoner_present", scope: "planet" },
      { actorRole: "insurgent", environId: "env_01", planetId: "planet_01" },
    ),
    false,
  );

  // summon_sovereign: respects threshold & alignment, shifts loyalty, NEVER triggers rebellion
  const baseCampaign = ruleContext.campaign;
  const sovCampaign: CampaignPack = {
    ...baseCampaign,
    galaxy: {
      ...baseCampaign.galaxy,
      systems: baseCampaign.galaxy.systems.map((s) => ({
        ...s,
        planets: s.planets.map((p) =>
          p.id === "planet_01" ? { ...p, sovereignId: "sov_alpha" } : p,
        ),
      })),
    },
    sovereigns: [
      {
        id: "sov_alpha",
        name: "Regional Sovereign Alpha",
        provinceId: "prov_alpha",
        homePlanetId: "planet_01",
        sovereignConfig: {
          activationThreshold: 1,
          alignmentEligibility: ["hegemony"],
          immobile: true,
        },
      },
    ],
  };
  const sovCtx = { ...ruleContext, campaign: sovCampaign };

  // Wrong alignment (insurgent) -> does not activate
  const wrongAlign = executeEffects([{ kind: "summon_sovereign" }], baseState, {
    ruleContext: sovCtx,
    actorRole: "insurgent",
    planetId: "planet_01",
    environId: "env_01",
  });
  assert.equal(
    wrongAlign.sideEffects.some((s) => s.kind === "summon_sovereign" && s.activated === false),
    true,
  );

  // Eligible hegemony -> activates, shifts loyalty by +1, never triggers rebellion
  const stateNeutral = {
    ...baseState,
    board: {
      ...board,
      planets: {
        ...board.planets,
        planet_01: { ...board.planets["planet_01"]!, loyalty: 0 as const },
      },
    },
  };
  const rightAlign = executeEffects([{ kind: "summon_sovereign" }], stateNeutral, {
    ruleContext: sovCtx,
    actorRole: "hegemony",
    planetId: "planet_01",
    environId: "env_01",
  });
  assert.equal(rightAlign.state.board!.planets["planet_01"]!.loyalty, 1);
  assert.equal(rightAlign.state.board!.planets["planet_01"]!.controlState, "hegemony_controlled");
  assert.equal(
    rightAlign.sideEffects.some(
      (s) => s.kind === "summon_sovereign" && s.activated === true && s.triggersRebellion === false,
    ),
    true,
  );

  // adjust_resource: cumulative grants/deductions, clamps to [0, cap] (99/199), private visibility under relocatable_extension
  const adjHeg1 = executeEffects(
    [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 50 }],
    baseState,
    { ruleContext, actorRole: "hegemony", planetId: "planet_01" },
  );
  assert.equal(adjHeg1.state.board!.resourcesByRole?.hegemony, 50);
  const adjHeg2 = executeEffects(
    [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: -10 }],
    adjHeg1.state,
    { ruleContext, actorRole: "hegemony", planetId: "planet_01" },
  );
  assert.equal(adjHeg2.state.board!.resourcesByRole?.hegemony, 40);
  const adjHegCap = executeEffects(
    [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 500 }],
    adjHeg2.state,
    { ruleContext, actorRole: "hegemony", planetId: "planet_01" },
  );
  const hegSide = adjHegCap.sideEffects.find((s) => s.kind === "adjust_resource");
  assert.ok(hegSide !== undefined && hegSide.kind === "adjust_resource");
  assert.equal(hegSide.cap, 99);
  assert.equal(hegSide.before, 40);
  assert.equal(hegSide.after, 99);

  // force_points currency is independent of resources currency
  const adjFp = executeEffects(
    [{ kind: "adjust_resource", target: "hegemony", currency: "force_points", delta: 7 }],
    adjHeg2.state,
    { ruleContext, actorRole: "hegemony", planetId: "planet_01" },
  );
  assert.equal(adjFp.state.board!.forcePointsByRole?.hegemony, 7);
  assert.equal(adjFp.state.board!.resourcesByRole?.hegemony, 40);

  // Under relocatable_extension, Insurgent resource adjustments are private ("insurgent" visibility)
  const relocRuleCtx = {
    ...ruleContext,
    ruleset: {
      ...ruleContext.ruleset,
      hqMode: "relocatable_extension" as const,
      config: { ...ruleContext.ruleset.config, hqMode: "relocatable_extension" as const },
    },
  };
  const adjIns = executeEffects(
    [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 500 }],
    baseState,
    { ruleContext: relocRuleCtx, actorRole: "insurgent", planetId: "planet_01" },
  );
  const insSide = adjIns.sideEffects.find((s) => s.kind === "adjust_resource");
  assert.ok(insSide !== undefined && insSide.kind === "adjust_resource");
  assert.equal(insSide.cap, 199);
  assert.equal(insSide.after, 199);
  assert.equal(adjIns.events[0]?.visibility, "insurgent");

  // Galactic adjust_resource: clamps [0, 99] and [0, 199], rejects force_points on Galactic treasury,
  // and summon_sovereign enforces existence + alignment + threshold
  const galWithoutSov = executeGalacticEventEffects(
    galState,
    {
      id: "gev_syn_nosov",
      name: "Synthetic Missing Sovereign",
      duration: "immediate",
      visibility: "public",
      targetPhase: "any",
      effects: [{ kind: "summon_sovereign" }],
    },
    { actorRole: "hegemony", planetId: "planet_01", environId: "env_01" },
  );
  assert.equal(galWithoutSov.state.planets["planet_01"]!.loyalty, 1);

  assert.throws(() =>
    executeGalacticEventEffects(
      galState,
      {
        id: "gev_syn_bad_currency",
        name: "Synthetic Force Points On Galactic",
        duration: "immediate",
        visibility: "public",
        targetPhase: "any",
        effects: [{ kind: "adjust_resource", target: "hegemony", currency: "force_points", delta: 5 }],
      },
      { actorRole: "hegemony", planetId: "planet_01", environId: "env_01" },
    ),
  );

  const galWithSov: GalacticState = {
    ...galState,
    planets: {
      ...galState.planets,
      planet_01: {
        ...galState.planets["planet_01"]!,
        loyalty: 0,
        sovereign: {
          id: "sov_gal_1",
          activationThreshold: 1,
          alignmentEligibility: ["hegemony"],
        },
      },
    },
  };
  const galResClamp = executeGalacticEventEffects(
    galWithSov,
    {
      id: "gev_syn_clamp",
      name: "Synthetic Clamp Test",
      duration: "immediate",
      visibility: "public",
      targetPhase: "any",
      effects: [
        { kind: "adjust_resource", target: "hegemony", currency: "resources", delta: -999 },
        { kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 999 },
        { kind: "summon_sovereign" },
      ],
    },
    { actorRole: "hegemony", planetId: "planet_01", environId: "env_01" },
  );
  assert.equal(galResClamp.state.resources.hegemony, 0);
  assert.equal(galResClamp.state.resources.insurgent, 199);
  assert.equal(galResClamp.state.planets["planet_01"]!.loyalty, 1);
  assert.equal(galResClamp.state.planets["planet_01"]!.sovereign?.activated, true);
});

// ============================================================================
// 5. Synthetic Tier 2 (Province) & Tier 3 (Galactic) Smoke Runs
// ============================================================================

test("Phase 2D: generic Tier 2 & Tier 3 smoke runner executes synthetic multi-seed deterministic runs", async () => {
  const base = createTestCampaign();
  const baseScn = base.scenarios[0]!;
  const syntheticCampaign: CampaignPack = {
    ...base,
    manifest: { ...base.manifest, schemaVersion: "0.2.0" },
    galaxy: {
      ...base.galaxy,
      provinces: [
        {
          id: "prov_alpha",
          name: "Alpha Province",
          capitalPlanetId: "planet_01",
          taxScheduleSlot: 1,
          adjacentProvinceIds: [],
        },
      ],
      systems: base.galaxy.systems.map((s) => ({
        ...s,
        provinceId: "prov_alpha",
        planets: [
          ...s.planets.map((p) => ({
            ...p,
            taxValue: 2,
            isProvincialCapital: true,
            secretEligible: true,
            environs: p.environs.map((e, idx) => ({
              ...e,
              hidingCapacity: e.size,
              isHqEligible: idx === 0,
            })),
          })),
          {
            id: "planet_hq_site",
            name: "Hidden Outpost World",
            earlyStart: 0 as const,
            lateStart: -1 as const,
            defaultPdbLevel: 0 as const,
            taxValue: 1,
            isProvincialCapital: false,
            secretEligible: false,
            environs: [
              {
                id: "env_hq_site",
                name: "Deep Caverns",
                environType: "subterranean" as const,
                actionSection: "special" as const,
                size: 2,
                resourceRating: 1,
                coupRating: null,
                speciesTags: [],
                creatureId: null,
                hidingCapacity: 3,
                isHqEligible: true,
              },
            ],
          },
        ],
      })),
    },
    units: base.units.map((u) => ({
      ...u,
      availableTiers: ["star_system", "province", "galactic"],
    })),
    galacticEvents: [
      {
        id: "gev_syn_01",
        name: "Synthetic Event One",
        duration: "immediate",
        visibility: "public",
        targetPhase: "any",
        effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 1 }],
      },
      {
        id: "gev_syn_02",
        name: "Synthetic Event Two",
        duration: "until_game_turn_end",
        visibility: "public",
        targetPhase: "resource_admin",
        effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 1 }],
      },
    ],
    strategicAssignments: [
      {
        id: "sa_syn_01",
        name: "Synthetic Patrol Assignment",
        provinceIds: ["prov_alpha"],
      },
    ],
    planetarySecrets: [
      {
        id: "sec_syn_01",
        name: "Synthetic Cache",
        secretType: "cache",
        revealTiming: "insurgent_opposing_search_start",
        privateToDiscoverer: false,
        removableByArchive: false,
        oneShot: true,
        rebellionResourceExempt: false,
        effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 2 }],
      },
    ],
    scenarios: [
      {
        ...baseScn,
        id: "scn_syn_province",
        turnLimit: 4,
        activeProvinceIds: ["prov_alpha"],
        ruleset: {
          ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
          tier: "province",
          hqMode: "relocatable_extension",
        },
      },
      {
        ...baseScn,
        id: "scn_syn_galactic",
        turnLimit: 4,
        activeProvinceIds: ["prov_alpha"],
        ruleset: {
          ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
          tier: "galactic",
          hqMode: "fixed_baseline",
        },
      },
    ],
  };

  const provReport = await runTierSmoke(syntheticCampaign, "scn_syn_province", { seeds: 10 });
  assert.equal(provReport.faults, 0, provReport.errors.join("\n"));
  assert.equal(provReport.infiniteLoops, 0);
  assert.equal(provReport.invariantViolations, 0);
  assert.equal(provReport.replayMismatches, 0);
  assert.equal(provReport.replayParityPercent, 100);
  assert.equal(provReport.seedsRun, 10);

  const galReport = await runTierSmoke(syntheticCampaign, "scn_syn_galactic", { seeds: 10 });
  assert.equal(galReport.faults, 0, galReport.errors.join("\n"));
  assert.equal(galReport.infiniteLoops, 0);
  assert.equal(galReport.invariantViolations, 0);
  assert.equal(galReport.replayMismatches, 0);
  assert.equal(galReport.replayParityPercent, 100);
  assert.equal(galReport.seedsRun, 10);

  // HQ-forbidden scenario must fault (never bypass HQ eligibility) and report 0% replay parity on all-fault runs
  const forbiddenCampaign: CampaignPack = {
    ...syntheticCampaign,
    galaxy: {
      ...syntheticCampaign.galaxy,
      systems: syntheticCampaign.galaxy.systems.map((s) => ({
        ...s,
        hqForbidden: true,
      })),
    },
  };
  const faultReport = await runTierSmoke(forbiddenCampaign, "scn_syn_province", { seeds: 3 });
  assert.equal(faultReport.faults, 3);
  assert.equal(faultReport.replayParityPercent, 0);
  assert.equal(faultReport.avgTurns, 0);
});

// ============================================================================
// 6. Codex PR #8 Review Regressions
// ============================================================================

test("Phase 2D regression: compileRuleset rejects unwired dice-based mission resolution on star_system", () => {
  assert.throws(
    () =>
      compileRuleset({
        ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
        tier: "star_system",
        variantFlags: {
          ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
          actionResolutionMode: "dice_table",
          diceBasedMissionResolution: true,
        },
      }),
    (err: unknown) =>
      err instanceof RulesCompilationError && err.code === "UNSUPPORTED_ACTION_RESOLUTION_MODE",
  );

  assert.throws(
    () =>
      compileRuleset({
        ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
        tier: "star_system",
        variantProfile: "extended_overhaul",
      }),
    (err: unknown) => err instanceof RulesCompilationError && err.code === "UNSUPPORTED_VARIANT",
  );

  // Explicit opt-out on star_system still rejects unwired extended_overhaul profile
  assert.throws(
    () =>
      compileRuleset({
        ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
        tier: "star_system",
        variantProfile: "extended_overhaul",
        variantFlags: {
          ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
          diceBasedMissionResolution: false,
        },
      }),
    (err: unknown) => err instanceof RulesCompilationError && err.code === "UNSUPPORTED_VARIANT",
  );

  const optedOutConfig: RulesetConfig = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tier: "province",
    variantProfile: "extended_overhaul",
    variantFlags: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
      diceBasedMissionResolution: false,
    },
  };
  assert.equal(compileRuleset(optedOutConfig).variants.activeIds.includes("VAR-EO-04"), false);
  // Explicit opt-out keeps province extended_overhaul resolver output without VAR-EO-04 (and excludes Galactic-only VAR-EO-12)
  const optedOut = variantRules.resolveVariants(optedOutConfig);
  assert.equal(optedOut.suppressions["suppressStandardBonusDraws"], false);
  assert.equal(optedOut.activeIds.includes("VAR-EO-12"), false);
});

test("Phase 2D regression: summon_sovereign persists one-time activation in StarSystemBoardState", () => {
  const ruleContext = createTestRuleContext();
  const baseState = createTestGameState();
  const board = baseState.board!;
  const baseCampaign = ruleContext.campaign;
  const sovCampaign: CampaignPack = {
    ...baseCampaign,
    galaxy: {
      ...baseCampaign.galaxy,
      systems: baseCampaign.galaxy.systems.map((s) => ({
        ...s,
        planets: s.planets.map((p) =>
          p.id === "planet_01" ? { ...p, sovereignId: "sov_once" } : p,
        ),
      })),
    },
    sovereigns: [
      {
        id: "sov_once",
        name: "One-Time Sovereign",
        provinceId: "prov_alpha",
        homePlanetId: "planet_01",
        sovereignConfig: {
          activationThreshold: 1,
          alignmentEligibility: ["hegemony"],
          immobile: true,
        },
      },
    ],
  };
  const sovCtx = { ...ruleContext, campaign: sovCampaign };
  const stateNeutral = {
    ...baseState,
    board: {
      ...board,
      planets: {
        ...board.planets,
        planet_01: { ...board.planets["planet_01"]!, loyalty: 0 as const },
      },
    },
  };

  const first = executeEffects([{ kind: "summon_sovereign" }], stateNeutral, {
    ruleContext: sovCtx,
    actorRole: "hegemony",
    planetId: "planet_01",
    environId: "env_01",
  });
  assert.equal(first.state.board!.planets["planet_01"]!.loyalty, 1);
  assert.deepEqual(first.state.board!.activatedSovereignIds, ["sov_once"]);
  assert.equal(first.events.length, 1);
  assert.equal(
    first.sideEffects.some((s) => s.kind === "summon_sovereign" && s.activated === true),
    true,
  );

  const second = executeEffects([{ kind: "summon_sovereign" }], first.state, {
    ruleContext: sovCtx,
    actorRole: "hegemony",
    planetId: "planet_01",
    environId: "env_01",
  });
  assert.equal(second.state.board!.planets["planet_01"]!.loyalty, 1);
  assert.deepEqual(second.state.board!.activatedSovereignIds, ["sov_once"]);
  assert.equal(second.events.length, 0);
  assert.equal(
    second.sideEffects.some((s) => s.kind === "summon_sovereign" && s.activated === false),
    true,
  );
});

test("Phase 2D regression: projectPromptContext preserves typed Galactic numeric and boolean fields", () => {
  assert.deepEqual(
    projectPromptContext("galactic.payUpkeep", { turn: 2, resources: 50 }),
    { turn: 2, resources: 50 },
  );
  assert.deepEqual(
    projectPromptContext("galactic.purchaseUnits", { turn: 3, role: "insurgent", resources: 120 }),
    { turn: 3, role: "insurgent", resources: 120 },
  );
  assert.deepEqual(
    projectPromptContext("galactic.setupArrangeAssignments", {
      setupStage: "setup_arrange_assignments",
      cardCount: 14,
    }),
    { setupStage: "setup_arrange_assignments", cardCount: 14 },
  );
  assert.deepEqual(
    projectPromptContext("galactic.revealAssignment", {
      turn: 4,
      exhausted: false,
      willLiftRestrictions: true,
    }),
    { turn: 4, exhausted: false, willLiftRestrictions: true },
  );
  assert.deepEqual(
    projectPromptContext("galactic.reconstructAssignments", {
      turn: 5,
      exhausted: true,
      willLiftRestrictions: false,
    }),
    { turn: 5, exhausted: true, willLiftRestrictions: false },
  );
});

test("Phase 2D regression: smoke-tiers excludes random choose_one from player-choice indexes", async () => {
  const mixedEvent: GalacticEventDef = {
    id: "gev_syn_mixed_choice",
    name: "Synthetic Random Then Player Choice",
    duration: "immediate",
    visibility: "public",
    targetPhase: "any",
    effects: [
      {
        kind: "choose_one",
        chooser: "random",
        onNoneFeasible: "skip",
        options: [
          {
            id: "random_a",
            effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 1 }],
          },
          {
            id: "random_b",
            effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 2 }],
          },
        ],
      },
      {
        kind: "choose_one",
        chooser: "phasing",
        onNoneFeasible: "skip",
        options: [
          {
            id: "actor_a",
            effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 1 }],
          },
          {
            id: "actor_b",
            effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 2 }],
          },
        ],
      },
    ],
  };
  const galState = createSyntheticGalacticState([mixedEvent]);
  const opts = buildEventOptionsForState(galState);
  assert.equal(opts.chosenOptionIdByEventId?.["gev_syn_mixed_choice"], "actor_a");

  const base = createTestCampaign();
  const baseScn = base.scenarios[0]!;
  const campaign: CampaignPack = {
    ...base,
    manifest: { ...base.manifest, schemaVersion: "0.2.0" },
    galaxy: {
      ...base.galaxy,
      provinces: [
        {
          id: "prov_alpha",
          name: "Alpha Province",
          capitalPlanetId: "planet_01",
          taxScheduleSlot: 1,
          adjacentProvinceIds: [],
        },
      ],
      systems: base.galaxy.systems.map((s) => ({
        ...s,
        provinceId: "prov_alpha",
        planets: [
          ...s.planets.map((p) => ({
            ...p,
            taxValue: 2,
            isProvincialCapital: true,
            secretEligible: true,
            environs: p.environs.map((e, idx) => ({ ...e, hidingCapacity: e.size, isHqEligible: idx === 0 })),
          })),
          {
            id: "planet_hq_site",
            name: "Hidden Outpost World",
            earlyStart: 0 as const,
            lateStart: -1 as const,
            defaultPdbLevel: 0 as const,
            taxValue: 1,
            isProvincialCapital: false,
            secretEligible: false,
            environs: [
              {
                id: "env_hq_site",
                name: "Deep Caverns",
                environType: "subterranean" as const,
                actionSection: "special" as const,
                size: 2,
                resourceRating: 1,
                coupRating: null,
                speciesTags: [],
                creatureId: null,
                hidingCapacity: 3,
                isHqEligible: true,
              },
            ],
          },
        ],
      })),
    },
    units: base.units.map((u) => ({
      ...u,
      availableTiers: ["star_system", "province", "galactic"],
    })),
    galacticEvents: [mixedEvent],
    strategicAssignments: [{ id: "sa_syn_01", name: "Synthetic Assignment", provinceIds: ["prov_alpha"] }],
    planetarySecrets: [
      {
        id: "sec_syn_01",
        name: "Synthetic Cache",
        secretType: "cache",
        revealTiming: "insurgent_opposing_search_start",
        privateToDiscoverer: false,
        removableByArchive: false,
        oneShot: true,
        rebellionResourceExempt: false,
        effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 1 }],
      },
    ],
    scenarios: [
      {
        ...baseScn,
        id: "scn_syn_mixed_event",
        turnLimit: 2,
        activeProvinceIds: ["prov_alpha"],
        ruleset: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "galactic", hqMode: "fixed_baseline" },
      },
    ],
  };
  const smoke = await runTierSmoke(campaign, "scn_syn_mixed_event", { seeds: 5 });
  assert.equal(smoke.faults, 0, smoke.errors.join("\n"));
  assert.equal(smoke.replayMismatches, 0);
});

test("Phase 2D regression: smoke-tiers honors lateStartInsurgentControlled independently of loyalty", () => {
  const base = createTestCampaign();
  const baseScn = base.scenarios[0]!;
  const makeEnv = (id: string) => ({
    id,
    name: `Env ${id}`,
    environType: "urban" as const,
    actionSection: "urban" as const,
    size: 2,
    resourceRating: 1,
    coupRating: null,
    speciesTags: [],
    creatureId: null,
    hidingCapacity: 2,
    isHqEligible: true,
  });
  const lateCampaign: CampaignPack = {
    ...base,
    manifest: { ...base.manifest, schemaVersion: "0.2.0" },
    galaxy: {
      ...base.galaxy,
      provinces: [
        {
          id: "prov_alpha",
          name: "Alpha Province",
          capitalPlanetId: "p_unrest_heg",
          taxScheduleSlot: 1,
          adjacentProvinceIds: [],
        },
      ],
      systems: [
        {
          id: "sys_late",
          name: "Late System",
          provinceId: "prov_alpha",
          planets: [
            {
              id: "p_unrest_heg",
              name: "Unrest Hegemony",
              earlyStart: 0,
              lateStart: -2,
              lateStartInsurgentControlled: false,
              defaultPdbLevel: 1,
              environs: [makeEnv("env_uh")],
            },
            {
              id: "p_dissent_ins",
              name: "Dissent Insurgent",
              earlyStart: 0,
              lateStart: -1,
              lateStartInsurgentControlled: true,
              defaultPdbLevel: 1,
              environs: [makeEnv("env_di")],
            },
            {
              id: "p_loyalty_override",
              name: "Loyalty Override Only",
              earlyStart: 0,
              lateStart: 0,
              lateStartInsurgentControlled: false,
              defaultPdbLevel: 1,
              environs: [makeEnv("env_lo")],
            },
            {
              id: "p_ctrl_override",
              name: "Control Override Only",
              earlyStart: 0,
              lateStart: 1,
              lateStartInsurgentControlled: false,
              defaultPdbLevel: 1,
              environs: [makeEnv("env_co")],
            },
          ],
        },
      ],
    },
    scenarios: [
      {
        ...baseScn,
        id: "scn_late_ctrl",
        setupMode: "late_uprising",
        activeSystemIds: ["sys_late"],
        activeProvinceIds: ["prov_alpha"],
        planetOverrides: {
          p_loyalty_override: { loyalty: -2 },
          p_ctrl_override: { controlState: "insurgent_controlled" },
        },
        ruleset: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "galactic", hqMode: "fixed_baseline" },
      },
    ],
  };

  const state = buildInitialGalacticStateFromCampaign(lateCampaign, lateCampaign.scenarios[0]!, 1);
  assert.equal(state.planets["p_unrest_heg"]!.loyalty, -2);
  assert.equal(state.planets["p_unrest_heg"]!.controlState, "hegemony_controlled");
  assert.equal(state.planets["p_unrest_heg"]!.actualController, "hegemony");

  assert.equal(state.planets["p_dissent_ins"]!.loyalty, -1);
  assert.equal(state.planets["p_dissent_ins"]!.controlState, "insurgent_controlled");
  assert.equal(state.planets["p_dissent_ins"]!.actualController, "insurgent");

  assert.equal(state.planets["p_loyalty_override"]!.loyalty, -2);
  assert.equal(state.planets["p_loyalty_override"]!.controlState, "hegemony_controlled");
  assert.equal(state.planets["p_loyalty_override"]!.actualController, "hegemony");

  assert.equal(state.planets["p_ctrl_override"]!.loyalty, 1);
  assert.equal(state.planets["p_ctrl_override"]!.controlState, "insurgent_controlled");
  assert.equal(state.planets["p_ctrl_override"]!.actualController, "insurgent");
});

test("Phase 2D regression: smoke-tiers resolves event choices against sequentially updated state", async () => {
  const sequentialEvent: GalacticEventDef = {
    id: "gev_syn_seq_choice",
    name: "Synthetic Mutate Then Conditional Choice",
    duration: "immediate",
    visibility: "public",
    targetPhase: "any",
    effects: [
      { kind: "set_loyalty", level: 1, allowTriggerRebellion: false },
      {
        kind: "conditional",
        when: { kind: "planet_loyalty_in", levels: [1] },
        then: [
          {
            kind: "choose_one",
            chooser: "phasing",
            onNoneFeasible: "skip",
            options: [
              {
                id: "post_a",
                effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 1 }],
              },
              {
                id: "post_b",
                effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 2 }],
              },
            ],
          },
        ],
        else: [
          {
            kind: "choose_one",
            chooser: "phasing",
            onNoneFeasible: "skip",
            options: [
              {
                id: "pre_a",
                effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 1 }],
              },
              {
                id: "pre_b",
                effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 2 }],
              },
            ],
          },
        ],
      },
    ],
  };

  const baseState = createSyntheticGalacticState([sequentialEvent]);
  const neutralState: GalacticState = {
    ...baseState,
    planets: {
      ...baseState.planets,
      planet_01: { ...baseState.planets["planet_01"]!, loyalty: 0 },
    },
  };
  const opts = buildEventOptionsForState(neutralState);
  assert.equal(opts.chosenOptionIdByEventId?.["gev_syn_seq_choice"], "post_a");

  const base = createTestCampaign();
  const baseScn = base.scenarios[0]!;
  const campaign: CampaignPack = {
    ...base,
    manifest: { ...base.manifest, schemaVersion: "0.2.0" },
    galaxy: {
      ...base.galaxy,
      provinces: [
        {
          id: "prov_alpha",
          name: "Alpha Province",
          capitalPlanetId: "planet_01",
          taxScheduleSlot: 1,
          adjacentProvinceIds: [],
        },
      ],
      systems: base.galaxy.systems.map((s) => ({
        ...s,
        provinceId: "prov_alpha",
        planets: [
          ...s.planets.map((p) => ({
            ...p,
            earlyStart: 0 as const,
            taxValue: 2,
            isProvincialCapital: true,
            secretEligible: true,
            environs: p.environs.map((e, idx) => ({ ...e, hidingCapacity: e.size, isHqEligible: idx === 0 })),
          })),
          {
            id: "planet_hq_site",
            name: "Hidden Outpost World",
            earlyStart: 0 as const,
            lateStart: -1 as const,
            defaultPdbLevel: 0 as const,
            taxValue: 1,
            isProvincialCapital: false,
            secretEligible: false,
            environs: [
              {
                id: "env_hq_site",
                name: "Deep Caverns",
                environType: "subterranean" as const,
                actionSection: "special" as const,
                size: 2,
                resourceRating: 1,
                coupRating: null,
                speciesTags: [],
                creatureId: null,
                hidingCapacity: 3,
                isHqEligible: true,
              },
            ],
          },
        ],
      })),
    },
    units: base.units.map((u) => ({
      ...u,
      availableTiers: ["star_system", "province", "galactic"],
    })),
    galacticEvents: [sequentialEvent],
    strategicAssignments: [{ id: "sa_syn_01", name: "Synthetic Assignment", provinceIds: ["prov_alpha"] }],
    planetarySecrets: [
      {
        id: "sec_syn_01",
        name: "Synthetic Cache",
        secretType: "cache",
        revealTiming: "insurgent_opposing_search_start",
        privateToDiscoverer: false,
        removableByArchive: false,
        oneShot: true,
        rebellionResourceExempt: false,
        effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 1 }],
      },
    ],
    scenarios: [
      {
        ...baseScn,
        id: "scn_syn_seq_event",
        turnLimit: 2,
        activeProvinceIds: ["prov_alpha"],
        ruleset: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "galactic", hqMode: "fixed_baseline" },
      },
    ],
  };
  const smoke = await runTierSmoke(campaign, "scn_syn_seq_event", { seeds: 5 });
  assert.equal(smoke.faults, 0, smoke.errors.join("\n"));
  assert.equal(smoke.replayMismatches, 0);
});

test("Phase 2D regression: smoke-tiers initializes Galactic treasuries from startingResources", () => {
  const base = createTestCampaign();
  const baseScn = base.scenarios[0]!;
  const campaign: CampaignPack = {
    ...base,
    manifest: { ...base.manifest, schemaVersion: "0.2.0" },
    galaxy: {
      ...base.galaxy,
      provinces: [
        {
          id: "prov_alpha",
          name: "Alpha Province",
          capitalPlanetId: "planet_01",
          taxScheduleSlot: 1,
          adjacentProvinceIds: [],
        },
      ],
      systems: base.galaxy.systems.map((s) => ({ ...s, provinceId: "prov_alpha" })),
    },
    scenarios: [
      {
        ...baseScn,
        id: "scn_with_starting_res",
        activeProvinceIds: ["prov_alpha"],
        startingForcePoints: { hegemony: 5, insurgent: 4 },
        startingResources: { hegemony: 40, insurgent: 30 },
        ruleset: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "galactic", hqMode: "fixed_baseline" },
      },
      {
        ...baseScn,
        id: "scn_fp_only",
        activeProvinceIds: ["prov_alpha"],
        startingForcePoints: { hegemony: 5, insurgent: 4 },
        ruleset: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "galactic", hqMode: "fixed_baseline" },
      },
    ],
  };

  const withRes = buildInitialGalacticStateFromCampaign(campaign, campaign.scenarios[0]!, 1);
  assert.deepEqual(withRes.resources, { hegemony: 40, insurgent: 30 });

  const fpOnly = buildInitialGalacticStateFromCampaign(campaign, campaign.scenarios[1]!, 1);
  assert.deepEqual(fpOnly.resources, { hegemony: 12, insurgent: 8 });
});

test("Phase 2D regression: empty Strategic Assignment catalog bypasses reconstruction", async () => {
  const emptyAssignState: GalacticState = {
    ...createSyntheticGalacticState([]),
    stage: "strategic_assignment",
    activeRole: "hegemony",
  };
  const prompt = buildGalacticPrompt(emptyAssignState, "p_empty_sa");
  assert.ok(prompt !== null);
  assert.equal(prompt.kind, "galactic.revealAssignment");
  assert.equal(prompt.context["willLiftRestrictions"], true);
  assert.equal(prompt.context["exhausted"], false);
  assert.equal(
    validateGalacticAction(emptyAssignState, {
      kind: "galactic.reconstructAssignments",
      orderedCardIds: [],
    }).valid,
    false,
  );

  const base = createTestCampaign();
  const baseScn = base.scenarios[0]!;
  const campaign: CampaignPack = {
    ...base,
    manifest: { ...base.manifest, schemaVersion: "0.2.0" },
    galaxy: {
      ...base.galaxy,
      provinces: [
        {
          id: "prov_alpha",
          name: "Alpha Province",
          capitalPlanetId: "planet_01",
          taxScheduleSlot: 1,
          adjacentProvinceIds: [],
        },
      ],
      systems: base.galaxy.systems.map((s) => ({
        ...s,
        provinceId: "prov_alpha",
        planets: [
          ...s.planets.map((p) => ({
            ...p,
            taxValue: 2,
            isProvincialCapital: true,
            secretEligible: true,
            environs: p.environs.map((e, idx) => ({ ...e, hidingCapacity: e.size, isHqEligible: idx === 0 })),
          })),
          {
            id: "planet_hq_site",
            name: "Hidden Outpost World",
            earlyStart: 0 as const,
            lateStart: -1 as const,
            defaultPdbLevel: 0 as const,
            taxValue: 1,
            isProvincialCapital: false,
            secretEligible: false,
            environs: [
              {
                id: "env_hq_site",
                name: "Deep Caverns",
                environType: "subterranean" as const,
                actionSection: "special" as const,
                size: 2,
                resourceRating: 1,
                coupRating: null,
                speciesTags: [],
                creatureId: null,
                hidingCapacity: 3,
                isHqEligible: true,
              },
            ],
          },
        ],
      })),
    },
    units: base.units.map((u) => ({
      ...u,
      availableTiers: ["star_system", "province", "galactic"],
    })),
    strategicAssignments: [],
    scenarios: [
      {
        ...baseScn,
        id: "scn_empty_assignments",
        turnLimit: 3,
        activeProvinceIds: ["prov_alpha"],
        activeStrategicAssignmentIds: [],
        ruleset: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "galactic", hqMode: "fixed_baseline" },
      },
    ],
  };

  const smoke = await runTierSmoke(campaign, "scn_empty_assignments", { seeds: 5 });
  assert.equal(smoke.faults, 0, smoke.errors.join("\n"));
  assert.equal(smoke.infiniteLoops, 0);
  assert.equal(smoke.invariantViolations, 0);
  assert.equal(smoke.replayParityPercent, 100);
});

// ============================================================================
// 7. Codex PR #8 Review Round 3 Regressions
// ============================================================================

test("Phase 2D regression: smoke-tiers plans multi-event same-phase choices in execution order", () => {
  const ev1: GalacticEventDef = {
    id: "gev_ev1_set_loyalty",
    name: "Synthetic Mutator Event",
    duration: "until_game_turn_end",
    visibility: "public",
    targetPhase: "movement",
    effects: [{ kind: "set_loyalty", level: 1, allowTriggerRebellion: false }],
  };
  const ev2: GalacticEventDef = {
    id: "gev_ev2_branch_choice",
    name: "Synthetic Dependent Choice Event",
    duration: "until_game_turn_end",
    visibility: "public",
    targetPhase: "movement",
    effects: [
      {
        kind: "conditional",
        when: { kind: "planet_loyalty_in", levels: [1] },
        then: [
          {
            kind: "choose_one",
            chooser: "phasing",
            onNoneFeasible: "skip",
            options: [
              {
                id: "post_a",
                effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 1 }],
              },
              {
                id: "post_b",
                effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 2 }],
              },
            ],
          },
        ],
        else: [
          {
            kind: "choose_one",
            chooser: "phasing",
            onNoneFeasible: "skip",
            options: [
              {
                id: "pre_a",
                effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 1 }],
              },
              {
                id: "pre_b",
                effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 2 }],
              },
            ],
          },
        ],
      },
    ],
  };

  const base = createSyntheticGalacticState([ev1, ev2]);
  const state: GalacticState = {
    ...base,
    stage: "pt1_insurgent",
    activeRole: "insurgent",
    planets: {
      ...base.planets,
      planet_01: { ...base.planets["planet_01"]!, loyalty: 0 },
    },
    galacticEvents: {
      catalog: { [ev1.id]: ev1, [ev2.id]: ev2 },
      drawPile: [],
      activeEvents: [
        { eventId: ev1.id, name: ev1.name, duration: "until_game_turn_end", drawnOnTurn: 2, targetPhase: "movement" },
        { eventId: ev2.id, name: ev2.name, duration: "until_game_turn_end", drawnOnTurn: 2, targetPhase: "movement" },
      ],
      resolvedEventIds: [],
    },
  };

  const opts = buildEventOptionsForState(state, ["movement"]);
  assert.equal(opts.chosenOptionIdByEventId?.["gev_ev2_branch_choice"], "post_a");

  const moved = advanceGalacticSubPhase(state, "movement", opts);
  assert.equal(moved.state.planets["planet_01"]!.loyalty, 1);
  assert.equal(moved.state.resources.insurgent, 11);
});

test("Phase 2D regression: smoke-tiers preserves active, reserve, and excluded operative rosters", () => {
  const base = createTestCampaign();
  const baseScn = base.scenarios[0]!;
  const hegChar = base.characters.find((c) => c.role === "hegemony")!;
  const insChar = base.characters.find((c) => c.role === "insurgent")!;
  const excludedChar = {
    ...insChar,
    id: "op_excluded_from_scn",
    name: "Excluded Operative",
  };
  const reserveChar = {
    ...insChar,
    id: "op_reserve_only",
    name: "Reserve Operative",
  };
  const rosterCampaign: CampaignPack = {
    ...base,
    manifest: { ...base.manifest, schemaVersion: "0.2.0" },
    characters: [hegChar, insChar, excludedChar, reserveChar],
    galaxy: {
      ...base.galaxy,
      provinces: [
        {
          id: "prov_alpha",
          name: "Alpha Province",
          capitalPlanetId: "planet_01",
          taxScheduleSlot: 1,
          adjacentProvinceIds: [],
        },
      ],
      systems: base.galaxy.systems.map((s) => ({ ...s, provinceId: "prov_alpha" })),
    },
    scenarios: [
      {
        ...baseScn,
        id: "scn_roster_split",
        activeProvinceIds: ["prov_alpha"],
        reserveOperativeIds: [reserveChar.id],
        startingForces: {
          hegemony: { units: [], operativeIds: [hegChar.id], transportIds: [] },
          insurgent: { units: [], operativeIds: [], transportIds: [], possessionIds: [] },
        },
        ruleset: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "galactic", hqMode: "fixed_baseline" },
      },
    ],
  };

  const state = buildInitialGalacticStateFromCampaign(rosterCampaign, rosterCampaign.scenarios[0]!, 1);
  assert.equal(state.operatives[hegChar.id]?.lane, "mission_stack");
  assert.equal(state.operatives[reserveChar.id]?.lane, "reserve");
  assert.equal(state.operatives[reserveChar.id]?.planetId, null);
  assert.equal(state.operatives[reserveChar.id]?.environId, null);
  assert.equal(state.operatives[insChar.id], undefined);
  assert.equal(state.operatives[excludedChar.id], undefined);
  assert.deepEqual(state.startingOperativeCountByRole, { hegemony: 1, insurgent: 0 });
  assert.equal(
    evaluateGalacticCondition(state, { kind: "pool_nonempty", role: "insurgent" }, { actorRole: "insurgent" }),
    true,
  );
  const recruited = executeGalacticEventEffects(
    state,
    {
      id: "gev_syn_recruit_reserve",
      name: "Synthetic Recruit",
      duration: "immediate",
      visibility: "public",
      targetPhase: "any",
      effects: [{ kind: "recruit_operative", count: 1 }],
    },
    { actorRole: "insurgent", planetId: "planet_01", environId: "env_01" },
  );
  assert.equal(recruited.state.operatives[reserveChar.id]?.lane, "mission_stack");
});

test("Phase 2D regression: Star System entry points reject province and galactic tiers", () => {
  const campaign = createTestCampaign();
  const baseScn = campaign.scenarios[0]!;
  for (const tier of ["province", "galactic"] as const) {
    const cfg: RulesetConfig = { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier };
    // Shared compiler remains tier-independent
    assert.equal(compileRuleset(cfg).config.tier, tier);

    assert.throws(
      () => createStarSystemKernel(campaign, cfg),
      (err: unknown) => err instanceof RulesCompilationError && err.code === "UNSUPPORTED_TIER",
    );
    assert.throws(
      () => createStarSystemGameState({ campaign, scenarioId: baseScn.id, seed: 1, rulesetConfig: cfg }),
      (err: unknown) => err instanceof RulesCompilationError && err.code === "UNSUPPORTED_TIER",
    );
    assert.throws(
      () => createStarSystemSession(campaign, baseScn.id, 1, { rulesetConfig: cfg }),
      (err: unknown) => err instanceof RulesCompilationError && err.code === "UNSUPPORTED_TIER",
    );
  }
});

// ============================================================================
// 8. Codex PR #8 Review Round 4 Regressions
// ============================================================================

test("Phase 2D regression: smoke-tiers deploys authored starting military units and tracks unitPool", () => {
  const base = createTestCampaign();
  const baseScn = base.scenarios[0]!;
  const hegUnits = base.units.filter((u) => u.role === "hegemony");
  assert.ok(hegUnits.length >= 2);
  const tpl1 = hegUnits[0]!.id;
  const tpl2 = hegUnits[1]!.id;

  const campaign: CampaignPack = {
    ...base,
    manifest: { ...base.manifest, schemaVersion: "0.2.0" },
    galaxy: {
      ...base.galaxy,
      provinces: [
        {
          id: "prov_alpha",
          name: "Alpha Province",
          capitalPlanetId: "planet_01",
          taxScheduleSlot: 1,
          adjacentProvinceIds: [],
        },
      ],
      systems: base.galaxy.systems.map((s) => ({ ...s, provinceId: "prov_alpha" })),
    },
    units: base.units.map((u) => ({
      ...u,
      availableTiers: ["star_system", "province", "galactic"],
    })),
    scenarios: [
      {
        ...baseScn,
        id: "scn_authored_units",
        activeProvinceIds: ["prov_alpha"],
        startingForces: {
          hegemony: {
            units: [
              { unitTemplateId: tpl1, count: 2 },
              { unitTemplateId: tpl2, count: 1 },
            ],
            operativeIds: [],
            transportIds: [],
          },
          insurgent: {
            units: [],
            operativeIds: [],
            transportIds: [],
            possessionIds: [],
          },
        },
        ruleset: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "galactic", hqMode: "disabled" },
      },
    ],
  };

  const scenario = campaign.scenarios[0]!;
  const initState = buildInitialGalacticStateFromCampaign(campaign, scenario, 1);
  assert.equal(initState.setupStage, "setup_deploy_hegemony");
  assert.equal(initState.activeRole, "hegemony");
  assert.equal(initState.hq.mode, "disabled");

  const hegPlacements = buildSetupDeployUnitPlacements(initState, scenario, "hegemony");
  assert.deepEqual(
    hegPlacements.map((p) => p.unitTemplateId),
    [tpl1, tpl1, tpl2],
  );
  const insPlacements = buildSetupDeployUnitPlacements(initState, scenario, "insurgent");
  assert.deepEqual(insPlacements, []);

  const beforePool1 = initState.unitPool[tpl1]!;
  const beforePool2 = initState.unitPool[tpl2]!;
  const afterHeg = applyGalacticAction(initState, {
    kind: "galactic.setupDeploy",
    role: "hegemony",
    unitPlacements: hegPlacements,
    operativePlacements: [],
  }).state;
  const afterIns = applyGalacticAction(afterHeg, {
    kind: "galactic.setupDeploy",
    role: "insurgent",
    unitPlacements: insPlacements,
    operativePlacements: [],
  }).state;

  const deployedUnits = Object.values(afterIns.units).filter((u) => u.status === "on_map");
  assert.equal(deployedUnits.length, 3);
  assert.equal(deployedUnits.filter((u) => u.role === "hegemony").length, 3);
  assert.equal(deployedUnits.filter((u) => u.role === "insurgent").length, 0);
  assert.equal(afterIns.unitPool[tpl1], beforePool1 - 2);
  assert.equal(afterIns.unitPool[tpl2], beforePool2 - 1);
});

test("Phase 2D regression: enemy_prisoner_present (environ scope) requires discovery context on Planetary Secrets", () => {
  const base = createSyntheticGalacticState([]);
  const secretDef = {
    id: "sec_prisoner_check",
    name: "Detention Ledger",
    secretType: "archive_intel" as const,
    revealTiming: "insurgent_opposing_search_start" as const,
    privateToDiscoverer: false,
    removableByArchive: false,
    oneShot: true,
    rebellionResourceExempt: false,
    effects: [
      {
        kind: "conditional" as const,
        when: { kind: "enemy_prisoner_present" as const, scope: "environ" as const },
        then: [
          {
            kind: "adjust_resource" as const,
            target: "insurgent" as const,
            currency: "resources" as const,
            delta: -1,
          },
        ],
      },
    ],
  };

  const state: GalacticState = {
    ...base,
    stage: "pt1_insurgent",
    subPhase: "opposing_search_start",
    activeRole: "insurgent",
    resources: { hegemony: 10, insurgent: 20 },
    planets: {
      ...base.planets,
      planet_01: { ...base.planets["planet_01"]!, environIds: ["env_01", "env_02"] },
    },
    environs: {
      ...base.environs,
      env_02: {
        id: "env_02",
        planetId: "planet_01",
        environType: "wild",
        size: 3,
        isHqEligible: false,
        devastated: false,
        suppressed: false,
      },
    },
    operatives: {
      ...base.operatives,
      op_ins_2: {
        ...base.operatives["op_ins_active"]!,
        id: "op_ins_2",
        environId: "env_02",
      },
      op_heg_prisoner: {
        ...base.operatives["op_heg_active"]!,
        id: "op_heg_prisoner",
        lane: "prisoner",
        environId: "env_01",
      },
    },
    planetarySecretCatalog: { [secretDef.id]: secretDef },
    planetarySecrets: {
      planet_01: {
        planetId: "planet_01",
        secretId: secretDef.id,
        secretType: secretDef.secretType,
        revealed: false,
        inspectedByRoles: [],
        permanentlyRemoved: false,
        removableByArchive: false,
        rebellionResourceExempt: false,
        oneShot: true,
        consumed: false,
      },
    },
  };

  // Ambiguous reveal without environId or discovererOperativeId must be rejected before consumption
  const missingCtx = validateGalacticAction(state, {
    kind: "galactic.revealSecret",
    planetId: "planet_01",
  });
  assert.equal(missingCtx.valid, false);
  assert.match(missingCtx.reason, /environId or discovererOperativeId/i);
  assert.equal(state.planetarySecrets["planet_01"]!.consumed, false);
  assert.equal(state.resources.insurgent, 20);

  // Supplying env_01 succeeds, applies the penalty, and consumes the secret
  const resolved = applyGalacticAction(state, {
    kind: "galactic.revealSecret",
    planetId: "planet_01",
    environId: "env_01",
  }).state;
  assert.equal(resolved.resources.insurgent, 19);
  assert.equal(resolved.planetarySecrets["planet_01"]!.consumed, true);
});

test("Phase 2D regression: smoke-tiers preserves hqMode disabled without eligible HQ sites", async () => {
  const base = createTestCampaign();
  const baseScn = base.scenarios[0]!;
  const disabledHqCampaign: CampaignPack = {
    ...base,
    manifest: { ...base.manifest, schemaVersion: "0.2.0" },
    galaxy: {
      ...base.galaxy,
      provinces: [
        {
          id: "prov_alpha",
          name: "Alpha Province",
          capitalPlanetId: "planet_01",
          taxScheduleSlot: 1,
          adjacentProvinceIds: [],
        },
      ],
      systems: base.galaxy.systems.map((s) => ({
        ...s,
        provinceId: "prov_alpha",
        hqForbidden: true,
      })),
    },
    units: base.units.map((u) => ({
      ...u,
      availableTiers: ["star_system", "province", "galactic"],
    })),
    planetarySecrets: [],
    strategicAssignments: [],
    scenarios: [
      {
        ...baseScn,
        id: "scn_disabled_hq",
        turnLimit: 3,
        activeProvinceIds: ["prov_alpha"],
        activeStrategicAssignmentIds: [],
        ruleset: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "galactic", hqMode: "disabled" },
      },
    ],
  };

  const init = buildInitialGalacticStateFromCampaign(
    disabledHqCampaign,
    disabledHqCampaign.scenarios[0]!,
    1,
  );
  assert.equal(init.hq.mode, "disabled");
  assert.equal(init.setupStage, "setup_deploy_hegemony");

  const smoke = await runTierSmoke(disabledHqCampaign, "scn_disabled_hq", { seeds: 5 });
  assert.equal(smoke.faults, 0, smoke.errors.join("\n"));
  assert.equal(smoke.infiniteLoops, 0);
  assert.equal(smoke.invariantViolations, 0);
  assert.equal(smoke.replayParityPercent, 100);
});

// ============================================================================
// 9. Codex PR #8 Review Round 5 Regressions
// ============================================================================

test("Phase 2D regression: preserves separate per-stage choices for targetPhase 'any' events firing in both stages", () => {
  const dualStageEvent: GalacticEventDef = {
    id: "gev_any_dual_stage",
    name: "Synthetic Dual-Stage Event",
    duration: "until_game_turn_end",
    visibility: "public",
    targetPhase: "any",
    effects: [
      {
        kind: "conditional",
        when: { kind: "planet_loyalty_in", levels: [1] },
        then: [
          {
            kind: "choose_one",
            chooser: "phasing",
            onNoneFeasible: "skip",
            options: [
              {
                id: "pre_a",
                effects: [
                  { kind: "set_loyalty", level: 0, allowTriggerRebellion: false },
                  { kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 1 },
                ],
              },
              {
                id: "pre_b",
                effects: [
                  { kind: "set_loyalty", level: 0, allowTriggerRebellion: false },
                  { kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 2 },
                ],
              },
            ],
          },
        ],
        else: [
          {
            kind: "choose_one",
            chooser: "phasing",
            onNoneFeasible: "skip",
            options: [
              {
                id: "post_a",
                effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 2 }],
              },
              {
                id: "post_b",
                effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 3 }],
              },
            ],
          },
        ],
      },
    ],
  };

  const base = createSyntheticGalacticState([dualStageEvent]);
  const state: GalacticState = {
    ...base,
    stage: "galactic_event",
    activeRole: "hegemony",
    galacticEvents: {
      catalog: { [dualStageEvent.id]: dualStageEvent },
      drawPile: [],
      activeEvents: [
        {
          eventId: dualStageEvent.id,
          name: dualStageEvent.name,
          duration: "until_game_turn_end",
          drawnOnTurn: 2,
          targetPhase: "any",
        },
      ],
      resolvedEventIds: [],
    },
  };

  const opts = buildEventOptionsForState(state);
  assert.equal(opts.byStage?.galactic_event?.chosenOptionIdByEventId?.["gev_any_dual_stage"], "pre_a");
  assert.equal(
    opts.byStage?.resource_administration?.chosenOptionIdByEventId?.["gev_any_dual_stage"],
    "post_a",
  );

  const resolved = resolveGalacticEventStage(state, opts).state;
  assert.equal(resolved.planets["planet_01"]!.loyalty, 0);
  assert.equal(resolved.resources.hegemony, 11);
  assert.equal(resolved.resources.insurgent, 12);
});

test("Phase 2D regression: smoke-tiers preserves authored recruitmentSources (uprising militia spawns on start_rebellion)", () => {
  const base = createTestCampaign();
  const baseScn = base.scenarios[0]!;
  const insTpl = base.units.find((u) => u.role === "insurgent")!;
  const hegTpl = base.units.find((u) => u.role === "hegemony")!;

  const { recruitmentSources: _omitted, ...hegTplWithoutSources } = hegTpl;
  void _omitted;

  const campaign: CampaignPack = {
    ...base,
    manifest: { ...base.manifest, schemaVersion: "0.2.0" },
    galaxy: {
      ...base.galaxy,
      provinces: [
        {
          id: "prov_alpha",
          name: "Alpha Province",
          capitalPlanetId: "planet_01",
          taxScheduleSlot: 1,
          adjacentProvinceIds: [],
        },
      ],
      systems: base.galaxy.systems.map((s) => ({ ...s, provinceId: "prov_alpha" })),
    },
    units: [
      {
        ...insTpl,
        id: "u_ins_uprising",
        recruitmentSources: ["uprising"],
        availableTiers: ["star_system", "province", "galactic"],
      },
      {
        ...hegTplWithoutSources,
        id: "u_heg_default_src",
        availableTiers: ["star_system", "province", "galactic"],
      },
    ],
    scenarios: [
      {
        ...baseScn,
        id: "scn_uprising_sources",
        activeProvinceIds: ["prov_alpha"],
        ruleset: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "galactic", hqMode: "disabled" },
      },
    ],
  };

  const state = buildInitialGalacticStateFromCampaign(campaign, campaign.scenarios[0]!, 1);
  assert.deepEqual(state.unitTemplates["u_ins_uprising"]?.recruitmentSources, ["uprising"]);
  assert.deepEqual(state.unitTemplates["u_heg_default_src"]?.recruitmentSources, ["resource_track"]);

  const beforePool = state.unitPool["u_ins_uprising"]!;
  const afterReb = executeGalacticEventEffects(
    state,
    {
      id: "gev_syn_uprising",
      name: "Synthetic Uprising",
      duration: "immediate",
      visibility: "public",
      targetPhase: "any",
      effects: [{ kind: "start_rebellion" }],
    },
    { actorRole: "insurgent", planetId: "planet_01", environId: "env_01" },
  ).state;
  const spawnedCount = Object.values(afterReb.units).filter(
    (u) => u.status === "on_map" && u.templateId === "u_ins_uprising",
  ).length;
  assert.ok(spawnedCount > 0, "Expected uprising militia to spawn when recruitmentSources includes uprising");
  assert.equal(afterReb.unitPool["u_ins_uprising"], beforePool - spawnedCount);
});

// ============================================================================
// 10. Codex PR #8 Review Round 6 Regressions
// ============================================================================

test("Phase 2D regression: smoke-tiers initializes starting possessions as owned and preserves coupRating", () => {
  const base = createTestCampaign();
  const baseScn = base.scenarios[0]!;
  const campaign: CampaignPack = {
    ...base,
    manifest: { ...base.manifest, schemaVersion: "0.2.0" },
    galaxy: {
      ...base.galaxy,
      provinces: [
        {
          id: "prov_alpha",
          name: "Alpha Province",
          capitalPlanetId: "planet_01",
          taxScheduleSlot: 1,
          adjacentProvinceIds: [],
        },
      ],
      systems: base.galaxy.systems.map((s) => ({ ...s, provinceId: "prov_alpha" })),
    },
    scenarios: [
      {
        ...baseScn,
        id: "scn_possessions_and_coup",
        activeProvinceIds: ["prov_alpha"],
        ruleset: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "galactic", hqMode: "disabled" },
      },
    ],
  };

  const state = buildInitialGalacticStateFromCampaign(campaign, campaign.scenarios[0]!, 1);
  const startingIds = baseScn.startingForces.insurgent.possessionIds ?? [];
  assert.ok(startingIds.length > 0);
  for (const pid of startingIds) {
    assert.equal(state.possessions?.[pid]?.zone, "owned");
    assert.ok(
      state.possessions?.[pid]?.ownerOperativeId !== null,
      `Expected starting possession "${pid}" to have an owner`,
    );
    assert.equal(state.operatives[state.possessions![pid]!.ownerOperativeId!]?.role, "insurgent");
  }
  for (const [pid, pos] of Object.entries(state.possessions ?? {})) {
    if (!startingIds.includes(pid)) {
      assert.equal(pos.zone, "deck");
      assert.equal(pos.ownerOperativeId, null);
    }
  }

  // lose_possession removes one of the owned starting possessions cleanly
  const loseTarget = [...startingIds].sort()[0]!;
  const afterLose = executeGalacticEventEffects(
    state,
    {
      id: "gev_syn_lose_pos",
      name: "Synthetic Seizure",
      duration: "immediate",
      visibility: "public",
      targetPhase: "any",
      effects: [
        {
          kind: "lose_possession",
          target: "mission_group",
          count: 1,
          chooser: "phasing",
          disposal: "return_to_deck",
        },
      ],
    },
    { actorRole: "insurgent", chosenPossessionIds: [loseTarget] },
  ).state;
  assert.notEqual(afterLose.possessions?.[loseTarget]?.zone, "owned");

  // Authored coupRating preserved on Galactic environs
  assert.equal(state.environs["env_urban"]?.coupRating, 1);
  assert.equal(state.environs["env_wild"]?.coupRating, null);
  assert.equal(
    evaluateGalacticCondition(
      state,
      { kind: "has_coup_rating", expected: true },
      { actorRole: "insurgent", environId: "env_urban", planetId: "planet_01" },
    ),
    true,
  );
  assert.equal(
    evaluateGalacticCondition(
      state,
      { kind: "has_coup_rating", expected: true },
      { actorRole: "insurgent", environId: "env_wild", planetId: "planet_01" },
    ),
    false,
  );
});

test("Phase 2D regression: Province relocatable_extension HQ sweeps execute strictly during Insurgent player turn (slot1)", () => {
  const base = createTestCampaign();
  const baseScn = base.scenarios[0]!;
  const campaign: CampaignPack = {
    ...base,
    manifest: { ...base.manifest, schemaVersion: "0.2.0" },
    galaxy: {
      ...base.galaxy,
      provinces: [
        {
          id: "prov_alpha",
          name: "Alpha Province",
          capitalPlanetId: "planet_01",
          taxScheduleSlot: 1,
          adjacentProvinceIds: [],
        },
      ],
      systems: base.galaxy.systems.map((s) => ({
        ...s,
        provinceId: "prov_alpha",
        planets: [
          ...s.planets.map((p) => ({
            ...p,
            environs: p.environs.map((e, idx) => ({
              ...e,
              hidingCapacity: e.size,
              isHqEligible: idx === 0,
            })),
          })),
        ],
      })),
    },
    scenarios: [
      {
        ...baseScn,
        id: "scn_prov_sweep_slot",
        turnLimit: 4,
        activeProvinceIds: ["prov_alpha"],
        ruleset: {
          ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
          tier: "province",
          hqMode: "relocatable_extension",
        },
      },
    ],
  };

  const res = runProvinceSingleSeed(campaign, campaign.scenarios[0]!, 1);
  assert.equal(res.invariantViolations.length, 0);
  assert.equal(res.infiniteLoop, false);
  const sweepEntries = res.actionLog.filter((entry) => entry.includes(":hq.sweep:"));
  assert.ok(sweepEntries.length > 0, "Expected at least one Hegemony HQ sweep in Province smoke run");
  for (const entry of sweepEntries) {
    assert.match(entry, /:slot1:hq\.sweep:/, `Unexpected non-slot1 HQ sweep: ${entry}`);
  }
});

// ============================================================================
// 11. Codex PR #8 Review Round 7 Regressions
// ============================================================================

test("Phase 2D regression: smoke-tiers plans and passes separate choices for mid-turn checkpoint and PT3", () => {
  const dualCheckpointEvent: GalacticEventDef = {
    id: "gev_cp_pt3_dual",
    name: "Synthetic Mid-Turn Checkpoint And PT3 Event",
    duration: "until_game_turn_end",
    visibility: "public",
    targetPhase: "any",
    effects: [
      {
        kind: "conditional",
        when: { kind: "planet_loyalty_in", levels: [1] },
        then: [
          {
            kind: "choose_one",
            chooser: "phasing",
            onNoneFeasible: "skip",
            options: [
              {
                id: "cp_a",
                effects: [
                  { kind: "set_loyalty", level: 0, allowTriggerRebellion: false },
                  { kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 1 },
                ],
              },
              {
                id: "cp_b",
                effects: [
                  { kind: "set_loyalty", level: 0, allowTriggerRebellion: false },
                  { kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 2 },
                ],
              },
            ],
          },
        ],
        else: [
          {
            kind: "choose_one",
            chooser: "phasing",
            onNoneFeasible: "skip",
            options: [
              {
                id: "pt3_a",
                effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 2 }],
              },
              {
                id: "pt3_b",
                effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 3 }],
              },
            ],
          },
        ],
      },
    ],
  };

  const checkpointOnlyEvent: GalacticEventDef = {
    id: "gev_cp_only",
    name: "Synthetic Checkpoint Choose One",
    duration: "until_game_turn_end",
    visibility: "public",
    targetPhase: "checkpoint",
    effects: [
      {
        kind: "choose_one",
        chooser: "phasing",
        onNoneFeasible: "skip",
        options: [
          {
            id: "chk_a",
            effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 3 }],
          },
          {
            id: "chk_b",
            effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 4 }],
          },
        ],
      },
    ],
  };

  const base = createSyntheticGalacticState([dualCheckpointEvent, checkpointOnlyEvent]);
  const state: GalacticState = {
    ...base,
    stage: "pt2_hegemony",
    turnSlot: 2,
    activeRole: "hegemony",
    galacticEvents: {
      catalog: {
        [dualCheckpointEvent.id]: dualCheckpointEvent,
        [checkpointOnlyEvent.id]: checkpointOnlyEvent,
      },
      drawPile: [],
      activeEvents: [
        {
          eventId: dualCheckpointEvent.id,
          name: dualCheckpointEvent.name,
          duration: "until_game_turn_end",
          drawnOnTurn: 2,
          targetPhase: "any",
        },
        {
          eventId: checkpointOnlyEvent.id,
          name: checkpointOnlyEvent.name,
          duration: "until_game_turn_end",
          drawnOnTurn: 2,
          targetPhase: "checkpoint",
        },
      ],
      resolvedEventIds: [],
    },
  };

  const opts = buildEventOptionsForState(state, [
    "mid_turn_checkpoint",
    "checkpoint",
    "pt3_insurgent",
    "player_turn",
    "movement",
  ]);
  assert.equal(opts.byStage?.mid_turn_checkpoint?.chosenOptionIdByEventId?.["gev_cp_pt3_dual"], "cp_a");
  assert.equal(opts.byStage?.mid_turn_checkpoint?.chosenOptionIdByEventId?.["gev_cp_only"], "chk_a");
  assert.equal(opts.byStage?.pt3_insurgent?.chosenOptionIdByEventId?.["gev_cp_pt3_dual"], "pt3_a");

  const resolved = runHegemonyCheckpoint(state, opts).state;
  assert.equal(resolved.stage, "pt3_insurgent");
  assert.equal(resolved.planets["planet_01"]!.loyalty, 0);
  assert.equal(resolved.resources.hegemony, 14);
  assert.equal(resolved.resources.insurgent, 12);
});

test("Phase 2D regression: smoke-tiers plans and passes choices for end-of-turn checkpoint", () => {
  const eotEvent: GalacticEventDef = {
    id: "gev_eot_cp",
    name: "Synthetic End-Of-Turn Checkpoint Event",
    duration: "until_game_turn_end",
    visibility: "public",
    targetPhase: "end_of_turn_checkpoint",
    effects: [
      {
        kind: "choose_one",
        chooser: "phasing",
        onNoneFeasible: "skip",
        options: [
          {
            id: "eot_a",
            effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 2 }],
          },
          {
            id: "eot_b",
            effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 5 }],
          },
        ],
      },
    ],
  };

  const genericCheckpointEvent: GalacticEventDef = {
    id: "gev_generic_cp",
    name: "Synthetic Generic Checkpoint Event",
    duration: "until_game_turn_end",
    visibility: "public",
    targetPhase: "checkpoint",
    effects: [
      {
        kind: "choose_one",
        chooser: "phasing",
        onNoneFeasible: "skip",
        options: [
          {
            id: "gcp_a",
            effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 4 }],
          },
          {
            id: "gcp_b",
            effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 6 }],
          },
        ],
      },
    ],
  };

  const base = createSyntheticGalacticState([eotEvent, genericCheckpointEvent]);
  const state: GalacticState = {
    ...base,
    stage: "pt4_hegemony",
    turnSlot: 4,
    activeRole: "hegemony",
    galacticEvents: {
      catalog: {
        [eotEvent.id]: eotEvent,
        [genericCheckpointEvent.id]: genericCheckpointEvent,
      },
      drawPile: [],
      activeEvents: [
        {
          eventId: eotEvent.id,
          name: eotEvent.name,
          duration: "until_game_turn_end",
          drawnOnTurn: 2,
          targetPhase: "end_of_turn_checkpoint",
        },
        {
          eventId: genericCheckpointEvent.id,
          name: genericCheckpointEvent.name,
          duration: "until_game_turn_end",
          drawnOnTurn: 2,
          targetPhase: "checkpoint",
        },
      ],
      resolvedEventIds: [],
    },
  };

  const opts = buildEventOptionsForState(state, ["end_of_turn_checkpoint", "checkpoint"]);
  assert.equal(opts.byStage?.end_of_turn_checkpoint?.chosenOptionIdByEventId?.["gev_eot_cp"], "eot_a");
  assert.equal(opts.byStage?.end_of_turn_checkpoint?.chosenOptionIdByEventId?.["gev_generic_cp"], "gcp_a");

  const resolved = runHegemonyCheckpoint(state, opts).state;
  assert.equal(resolved.turn, 3);
  assert.equal(resolved.stage, "galactic_event");
  assert.equal(resolved.resources.hegemony, 12);
  assert.equal(resolved.resources.insurgent, 14);
});

test("Phase 2D regression: smoke-tiers runs checkpoint-targeted choose_one events with zero faults", async () => {
  const base = createTestCampaign();
  const baseScn = base.scenarios[0]!;
  const makeChooseOneCheckpointEvent = (id: string, targetPhase: string): GalacticEventDef => ({
    id,
    name: `Checkpoint Event ${id}`,
    duration: "until_game_turn_end",
    visibility: "public",
    targetPhase,
    effects: [
      {
        kind: "choose_one",
        chooser: "phasing",
        onNoneFeasible: "skip",
        options: [
          {
            id: `${id}_a`,
            effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 1 }],
          },
          {
            id: `${id}_b`,
            effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 2 }],
          },
        ],
      },
    ],
  });

  const campaign: CampaignPack = {
    ...base,
    manifest: { ...base.manifest, schemaVersion: "0.2.0" },
    galaxy: {
      ...base.galaxy,
      provinces: [
        {
          id: "prov_alpha",
          name: "Alpha Province",
          capitalPlanetId: "planet_01",
          taxScheduleSlot: 1,
          adjacentProvinceIds: [],
        },
      ],
      systems: base.galaxy.systems.map((s) => ({
        ...s,
        provinceId: "prov_alpha",
        planets: s.planets.map((p) => ({ ...p, defaultPdbLevel: 0 as const })),
      })),
    },
    units: base.units.map((u) => ({
      ...u,
      upkeepCost: 0,
      availableTiers: ["star_system", "province", "galactic"],
    })),
    galacticEvents: [
      makeChooseOneCheckpointEvent("gev_smoke_cp", "checkpoint"),
      makeChooseOneCheckpointEvent("gev_smoke_eot_cp", "end_of_turn_checkpoint"),
    ],
    planetarySecrets: [],
    strategicAssignments: [],
    scenarios: [
      {
        ...baseScn,
        id: "scn_checkpoint_events",
        turnLimit: 2,
        activeProvinceIds: ["prov_alpha"],
        activeStrategicAssignmentIds: [],
        ruleset: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "galactic", hqMode: "disabled" },
      },
    ],
  };

  const report = await runTierSmoke(campaign, "scn_checkpoint_events", { seeds: 5 });
  assert.equal(report.faults, 0, report.errors.join("\n"));
  assert.equal(report.infiniteLoops, 0);
  assert.equal(report.invariantViolations, 0);
  assert.equal(report.replayParityPercent, 100);
});

test("Phase 2D regression: smoke-tiers advances through opposing_search on Insurgent turns so both sides receive events", async () => {
  const base = createTestCampaign();
  const baseScn = base.scenarios[0]!;
  const opposingSearchEvent: GalacticEventDef = {
    id: "gev_opposing_search_both",
    name: "Synthetic Opposing Search Resource Event",
    duration: "until_game_turn_end",
    visibility: "public",
    targetPhase: "opposing_search",
    effects: [
      {
        kind: "choose_one",
        chooser: "phasing",
        onNoneFeasible: "skip",
        options: [
          {
            id: "os_a",
            effects: [{ kind: "adjust_resource", target: "actor", currency: "resources", delta: 3 }],
          },
          {
            id: "os_b",
            effects: [{ kind: "adjust_resource", target: "actor", currency: "resources", delta: 4 }],
          },
        ],
      },
    ],
  };

  const campaign: CampaignPack = {
    ...base,
    manifest: { ...base.manifest, schemaVersion: "0.2.0" },
    galaxy: {
      ...base.galaxy,
      provinces: [
        {
          id: "prov_alpha",
          name: "Alpha Province",
          capitalPlanetId: "planet_01",
          taxScheduleSlot: 1,
          adjacentProvinceIds: [],
        },
      ],
      systems: base.galaxy.systems.map((s) => ({
        ...s,
        provinceId: "prov_alpha",
        planets: s.planets.map((p) => ({ ...p, defaultPdbLevel: 0 as const })),
      })),
    },
    units: base.units.map((u) => ({
      ...u,
      upkeepCost: 0,
      availableTiers: ["star_system", "province", "galactic"],
    })),
    galacticEvents: [opposingSearchEvent],
    planetarySecrets: [],
    strategicAssignments: [],
    scenarios: [
      {
        ...baseScn,
        id: "scn_opposing_search_both",
        turnLimit: 1,
        startingResources: { hegemony: 0, insurgent: 0 },
        activeProvinceIds: ["prov_alpha"],
        activeStrategicAssignmentIds: [],
        ruleset: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "galactic", hqMode: "disabled" },
      },
    ],
  };

  const single = runGalacticSingleSeed(campaign, campaign.scenarios[0]!, 1);
  assert.equal(single.invariantViolations.length, 0, single.invariantViolations.join("\n"));
  assert.equal(single.infiniteLoop, false);
  assert.equal(single.resources.insurgent, 6, "Expected opposing_search event to fire on PT1 and PT3");
  assert.equal(single.resources.hegemony, 6, "Expected opposing_search event to fire on PT2 and PT4");

  const report = await runTierSmoke(campaign, "scn_opposing_search_both", { seeds: 3 });
  assert.equal(report.faults, 0, report.errors.join("\n"));
  assert.equal(report.infiniteLoops, 0);
  assert.equal(report.invariantViolations, 0);
  assert.equal(report.replayParityPercent, 100);
});
