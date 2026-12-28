/**
 * Clean-room synthetic Galactic fixture builder for Milestone 2B tests.
 * Uses strictly generic IDs (`prov_1`, `sys_1`, `p_01`, `env_p01`, etc.).
 */

import assert from "node:assert/strict";
import type {
  GalacticEventDef,
  PlanetarySecretDef,
  StrategicAssignmentDef,
} from "../../../engine/core/campaign.js";
import type { HqMode, RulesetConfig } from "../../../engine/core/config.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../../engine/core/config.js";
import type { EntityId, EnvironId, PlanetId, Role, SystemId } from "../../../engine/core/ids.js";
import { createRng } from "../../../engine/core/rng.js";
import type {
  GalacticEnvironState,
  GalacticOperativeState,
  GalacticPlanetState,
  GalacticProvinceState,
  GalacticState,
  GalacticSystemState,
  GalacticUnitTemplate,
  RevealSecretAction,
} from "../../../engine/rules/galactic/index.js";
import {
  applyGalacticAction,
  buildGalacticPrompt,
  HEGEMONY_RESOURCE_CAP,
  INSURGENT_RESOURCE_CAP,
  validateGalacticAction,
} from "../../../engine/rules/galactic/index.js";

export function createGalacticTestState(options?: {
  readonly hqMode?: HqMode;
  readonly seed?: number;
  readonly turn?: number;
  readonly turnLimit?: number;
  readonly stage?: GalacticState["stage"];
  readonly setupStage?: GalacticState["setupStage"];
  readonly hegemonyResources?: number;
  readonly insurgentResources?: number;
  readonly variantFlags?: Partial<RulesetConfig["variantFlags"]>;
}): GalacticState {
  const hqMode = options?.hqMode ?? "fixed_baseline";
  const ruleset: RulesetConfig = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tier: "galactic",
    hqMode,
    variantFlags: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
      ...(options?.variantFlags ?? {}),
    },
  };

  const provinces: Record<EntityId, GalacticProvinceState> = {
    prov_1: {
      id: "prov_1",
      name: "Province Alpha",
      capitalPlanetId: "p_01",
      taxScheduleSlot: 1,
      adjacentProvinceIds: ["prov_2"],
      capitalLost: false,
      lastTaxedTurn: null,
    },
    prov_2: {
      id: "prov_2",
      name: "Province Beta",
      capitalPlanetId: "p_02",
      taxScheduleSlot: 2,
      adjacentProvinceIds: ["prov_1", "prov_3"],
      capitalLost: false,
      lastTaxedTurn: null,
    },
    prov_3: {
      id: "prov_3",
      name: "Province Gamma",
      capitalPlanetId: "p_03",
      taxScheduleSlot: 3,
      adjacentProvinceIds: ["prov_2"],
      capitalLost: false,
      lastTaxedTurn: null,
    },
  };

  const systems: Record<SystemId, GalacticSystemState> = {};
  const planets: Record<PlanetId, GalacticPlanetState> = {};
  const environs: Record<EnvironId, GalacticEnvironState> = {};

  // Build 22 planets (enough for 8 gains * 2 = 16 exclusions + HQ + special planets)
  for (let i = 1; i <= 22; i += 1) {
    const pid = `p_${String(i).padStart(2, "0")}`;
    const sid = `sys_${String(i).padStart(2, "0")}`;
    const eid = `env_${pid}`;
    const provinceId =
      i === 1 ? "prov_1" : i === 2 ? "prov_2" : i === 3 ? "prov_3" : i <= 8 ? "prov_1" : i <= 15 ? "prov_2" : "prov_3";
    const isCentral = i === 1;
    const isFirstCap = i === 1;
    const isProvCap = i === 1 || i === 2 || i === 3;
    const isHomeworld = i === 4;
    const hqForbidden = i === 1;

    systems[sid] = {
      id: sid,
      provinceId,
      hqForbidden,
      planetIds: [pid],
    };

    planets[pid] = {
      id: pid,
      systemId: sid,
      provinceId,
      taxValue: i % 2 === 1 ? 5 : 4,
      loyalty: 0,
      initialLoyalty: 0,
      controlState: "hegemony_controlled",
      actualController: "hegemony",
      politicalState: "active",
      pdbLevel: i <= 3 ? 2 : 1,
      pdbStatus: "up",
      pdbUpkeepCost: i <= 3 ? 2 : 0,
      isProvincialCapital: isProvCap,
      isFirstProvinceCapital: isFirstCap,
      isCentralGovernmentSeat: isCentral,
      isStarFaringHomeworld: isHomeworld,
      secretEligible: i >= 18,
      suppressedUntilTurn: null,
      environIds: [eid],
    };

    environs[eid] = {
      id: eid,
      planetId: pid,
      environType: i % 2 === 0 ? "wild" : "urban",
      size: 2,
      isHqEligible: true,
      devastated: false,
      suppressed: false,
    };
  }

  const unitTemplates: Record<string, GalacticUnitTemplate> = {
    heg_elite: {
      id: "heg_elite",
      role: "hegemony",
      resourceCost: 6,
      upkeepCost: 3,
      unpaidUpkeepBehavior: "replace_or_remove",
      replacementUnitId: "heg_vet",
      recruitmentCategory: "any",
      recruitmentSources: ["resource_track"],
      atrocityCapabilities: ["devastate_environ"],
      environCombat: 4,
      spaceCombat: 2,
      mobile: true,
    },
    heg_vet: {
      id: "heg_vet",
      role: "hegemony",
      resourceCost: 4,
      upkeepCost: 1,
      unpaidUpkeepBehavior: "remove",
      recruitmentCategory: "any",
      recruitmentSources: ["resource_track"],
      atrocityCapabilities: [],
      environCombat: 3,
      spaceCombat: 1,
      mobile: true,
    },
    heg_militia: {
      id: "heg_militia",
      role: "hegemony",
      resourceCost: 2,
      upkeepCost: 0,
      unpaidUpkeepBehavior: "remove",
      recruitmentCategory: "any",
      recruitmentSources: ["resource_track"],
      atrocityCapabilities: [],
      environCombat: 1,
      spaceCombat: 0,
      mobile: false,
    },
    heg_dreadnought: {
      id: "heg_dreadnought",
      role: "hegemony",
      resourceCost: 10,
      upkeepCost: 4,
      unpaidUpkeepBehavior: "remove",
      recruitmentCategory: "space",
      recruitmentSources: ["resource_track"],
      atrocityCapabilities: ["devastate_environ", "destroy_planet"],
      environCombat: 0,
      spaceCombat: 6,
      mobile: true,
    },
    ins_urban_cell: {
      id: "ins_urban_cell",
      role: "insurgent",
      resourceCost: 3,
      upkeepCost: 0,
      unpaidUpkeepBehavior: "remove",
      recruitmentCategory: "urban",
      recruitmentSources: ["resource_track"],
      atrocityCapabilities: [],
      environCombat: 2,
      spaceCombat: 0,
      mobile: true,
    },
    ins_wild_ranger: {
      id: "ins_wild_ranger",
      role: "insurgent",
      resourceCost: 3,
      upkeepCost: 0,
      unpaidUpkeepBehavior: "remove",
      recruitmentCategory: "wild",
      recruitmentSources: ["resource_track"],
      atrocityCapabilities: [],
      environCombat: 2,
      spaceCombat: 0,
      mobile: true,
    },
    ins_hq_elite: {
      id: "ins_hq_elite",
      role: "insurgent",
      resourceCost: 5,
      upkeepCost: 0,
      unpaidUpkeepBehavior: "remove",
      recruitmentCategory: "any",
      recruitmentSources: ["hq_only"],
      atrocityCapabilities: [],
      environCombat: 4,
      spaceCombat: 2,
      mobile: true,
    },
    ins_militia: {
      id: "ins_militia",
      role: "insurgent",
      resourceCost: 0,
      upkeepCost: 0,
      unpaidUpkeepBehavior: "remove",
      recruitmentCategory: "any",
      recruitmentSources: ["uprising"],
      atrocityCapabilities: [],
      environCombat: 1,
      spaceCombat: 0,
      mobile: false,
    },
  };

  const operatives: Record<string, GalacticOperativeState> = {
    op_heg_1: {
      id: "op_heg_1",
      role: "hegemony",
      planetId: "p_01",
      environId: "env_p_01",
      lane: "mission_stack",
      wounds: 0,
      maxEndurance: 4,
      intelligence: 3,
      navigation: 2,
      spaceLeadership: 3,
      detected: false,
      disabled: false,
      guardedByOperativeId: null,
      questioningPrisonerId: null,
      disturbedThisTurn: false,
      suspendedQuestioningHealingPending: false,
    },
    op_heg_guard: {
      id: "op_heg_guard",
      role: "hegemony",
      planetId: "p_01",
      environId: "env_p_01",
      lane: "mission_stack",
      wounds: 0,
      maxEndurance: 3,
      intelligence: 1,
      navigation: 1,
      spaceLeadership: 1,
      detected: false,
      disabled: false,
      guardedByOperativeId: null,
      questioningPrisonerId: null,
      disturbedThisTurn: false,
      suspendedQuestioningHealingPending: false,
    },
    op_ins_1: {
      id: "op_ins_1",
      role: "insurgent",
      planetId: "p_05",
      environId: "env_p_05",
      lane: "mission_stack",
      wounds: 0,
      maxEndurance: 4,
      intelligence: 3,
      navigation: 3,
      spaceLeadership: 2,
      detected: false,
      disabled: false,
      guardedByOperativeId: null,
      questioningPrisonerId: null,
      disturbedThisTurn: false,
      suspendedQuestioningHealingPending: false,
    },
    op_ins_prisoner: {
      id: "op_ins_prisoner",
      role: "insurgent",
      planetId: "p_01",
      environId: "env_p_01",
      lane: "prisoner",
      wounds: 2,
      maxEndurance: 4,
      intelligence: 2,
      navigation: 2,
      spaceLeadership: 1,
      detected: true,
      disabled: false,
      guardedByOperativeId: "op_heg_guard",
      questioningPrisonerId: null,
      disturbedThisTurn: false,
      suspendedQuestioningHealingPending: false,
    },
  };

  const galacticEventCatalog: Record<EntityId, GalacticEventDef> = {
    ge_immediate: {
      id: "ge_immediate",
      name: "Sector Broadcast",
      targetPhase: "galactic_event",
      visibility: "public",
      duration: "immediate",
      effects: [],
    },
    ge_turn: {
      id: "ge_turn",
      name: "Ion Storm",
      targetPhase: "movement",
      visibility: "public",
      duration: "until_game_turn_end",
      effects: [],
    },
    ge_perm: {
      id: "ge_perm",
      name: "Hyperroute Collapse",
      targetPhase: "movement",
      visibility: "public",
      duration: "permanent",
      effects: [],
    },
  };

  const strategicAssignmentCatalog: Record<EntityId, StrategicAssignmentDef> = {};
  const defaultOrder: EntityId[] = [];
  for (let i = 1; i <= 14; i += 1) {
    const id = `sa_${String(i).padStart(2, "0")}`;
    defaultOrder.push(id);
    strategicAssignmentCatalog[id] = {
      id,
      name: `Directive ${i}`,
      provinceIds: i % 2 === 1 ? ["prov_1", "prov_2"] : ["prov_2", "prov_3"],
    };
  }

  const planetarySecretCatalog: Record<EntityId, PlanetarySecretDef> = {
    sec_trap: {
      id: "sec_trap",
      name: "Automated Minefield",
      secretType: "trap",
      revealTiming: "insurgent_opposing_search_start",
      privateToDiscoverer: false,
      removableByArchive: true,
      oneShot: true,
      rebellionResourceExempt: true,
      effects: [],
    },
    sec_cache: {
      id: "sec_cache",
      name: "Hidden Munitions Vault",
      secretType: "cache",
      revealTiming: "insurgent_opposing_search_start",
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [],
    },
    sec_archive: {
      id: "sec_archive",
      name: "Ancient Tactical Archive",
      secretType: "archive_intel",
      revealTiming: "insurgent_opposing_search_start",
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: false,
      rebellionResourceExempt: false,
      effects: [],
    },
  };

  return {
    turn: options?.turn ?? 1,
    turnLimit: options?.turnLimit ?? 20,
    turnSlot: 1,
    playerTurnOrdinal: 1,
    activeRole: "insurgent",
    setupStage: options?.setupStage ?? "setup_place_secrets",
    stage: options?.stage ?? "setup",
    subPhase: "start",
    resourceAdminSubStage: "taxation",
    upkeepCompletedThisTurn: false,
    purchaseCompletedByRole: { hegemony: false, insurgent: false },
    pdbPostureCompletedByRole: { hegemony: false, insurgent: false },
    ruleset,
    resourceCaps: {
      hegemony: HEGEMONY_RESOURCE_CAP,
      insurgent: INSURGENT_RESOURCE_CAP,
    },
    resources: {
      hegemony: options?.hegemonyResources ?? 20,
      insurgent: options?.insurgentResources ?? 20,
    },
    provinces,
    systems,
    planets,
    environs,
    unitTemplates,
    unitPool: {
      heg_elite: 5,
      heg_vet: 5,
      heg_militia: 5,
      heg_dreadnought: 2,
      ins_urban_cell: 5,
      ins_wild_ranger: 5,
      ins_hq_elite: 3,
      ins_militia: 10,
    },
    units: {},
    operatives,
    possessions: {
      pos_01: { id: "pos_01", zone: "deck", ownerOperativeId: null },
      pos_02: { id: "pos_02", zone: "deck", ownerOperativeId: null },
      pos_03: { id: "pos_03", zone: "deck", ownerOperativeId: null },
    },
    startingOperativeCountByRole: {
      hegemony: Object.values(operatives).filter(
        (op) => op.role === "hegemony" && op.lane !== "eliminated" && op.lane !== "reserve",
      ).length,
      insurgent: Object.values(operatives).filter(
        (op) => op.role === "insurgent" && op.lane !== "eliminated" && op.lane !== "reserve",
      ).length,
    },
    galacticEvents: {
      catalog: galacticEventCatalog,
      drawPile: ["ge_immediate", "ge_turn", "ge_perm"],
      activeEvents: [],
      resolvedEventIds: [],
    },
    strategicAssignments: {
      catalog: strategicAssignmentCatalog,
      queueOrder: defaultOrder,
      nextIndex: 0,
      activeCardId: null,
      restrictionsLifted: false,
      reconstructionCount: 0,
      insurgentPeekedCardId: null,
      emergencyMoveUsedThisTurn: false,
    },
    planetarySecretCatalog,
    planetarySecrets: {},
    hq: {
      mode: hqMode,
      locationEnvironId: null,
      locationPlanetId: null,
      revealed: false,
      disclosedOnTurn: null,
      intelGainCount: 0,
      excludedPlanetFacts: [],
      destroyed: false,
      resourcePurchasesPermanentlyProhibited: false,
      inTransitDestinationEnvironId: null,
      inTransitDestinationPlanetId: null,
      cooldownRemainingPlayerTurns: 0,
    },
    atrocityOpportunity: {
      active: false,
      triggerRole: null,
      planetId: null,
      environId: null,
      usedThisOpportunity: false,
    },
    atrocityHistory: [],
    questCatalog: {
      quest_1: {
        id: "quest_1",
        setFlags: ["quest_1_done"],
        rewardResources: 5,
      },
      quest_2: {
        id: "quest_2",
        requiredFlags: ["quest_1_done"],
        setFlags: ["quest_2_done"],
        rewardResources: 10,
      },
    },
    questProgress: {
      completedQuestIds: [],
      flags: {},
    },
    intelMissionVpByRole: {
      insurgent: 0,
      hegemony: 0,
    },
    pendingArchiveTrapPlanetId: null,
    pendingIntelRewardRole: null,
    pendingResourceTheft: null,
    pendingQuestioningResolution: null,
    pendingOrbitalStrike: null,
    pendingSpecialQuest: null,
    populationHomeworldPlanetIds: ["p_04"],
    rng: createRng(options?.seed ?? 42),
    outcome: null,
    checkpointLog: [],
    presentationBeats: [],
    nextBeatSeq: 1,
    nextUnitSeq: 1,
  };
}

/** Skips every remaining optional Resource Administration step, as both seats passing would. */
export function completeResourceAdministration(state: GalacticState): GalacticState {
  return {
    ...state,
    resourceAdminSubStage: "done",
    purchaseCompletedByRole: { hegemony: true, insurgent: true },
    pdbPostureCompletedByRole: { hegemony: true, insurgent: true },
  };
}

/** Moves `op_ins_1` onto `planetId` so it can discover the Planetary Secret there. */
export function withDiscovererAt(state: GalacticState, planetId: PlanetId): GalacticState {
  return {
    ...state,
    operatives: {
      ...state.operatives,
      op_ins_1: {
        ...state.operatives["op_ins_1"]!,
        planetId,
        environId: state.planets[planetId]!.environIds[0]!,
        lane: "mission_stack",
      },
    },
  };
}

/** Commits a reveal and returns the state, asserting which seat now owes which decision. */
export function revealExpectingChoice(
  state: GalacticState,
  action: RevealSecretAction,
  expected: { readonly role: Role; readonly choiceKind: string },
): GalacticState {
  assert.deepEqual(validateGalacticAction(state, action), { valid: true });
  const next = applyGalacticAction(state, action).state;
  const prompt = buildGalacticPrompt(next, "pending");
  assert.equal(prompt?.kind, "galactic.revealSecret");
  assert.equal(prompt?.role, expected.role);
  assert.equal(prompt?.context["choiceKind"], expected.choiceKind);
  assert.equal(next.planetarySecrets[action.planetId]?.revealed, true);
  return next;
}
