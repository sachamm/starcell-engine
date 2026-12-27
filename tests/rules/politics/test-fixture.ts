import type { CampaignPack } from "../../../engine/core/campaign.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../../engine/core/config.js";
import type { HandlerServices, RuleContext } from "../../../engine/rules/contracts.js";
import { compileRuleset } from "../../../engine/rules/compile.js";
import { composeRulesKernel } from "../../../engine/rules/compose.js";
import { ws3aDomainModule } from "../../../engine/rules/politics/module.js";
import { createStarSystemGameState } from "../../../engine/rules/setup.js";
import {
  createMockDomainModuleB,
  createMockIntentKernel,
} from "../../fixtures/mock-kernels/index.js";

/**
 * Clean-room synthetic campaign pack fixture for WS-3A tests (zero third-party names).
 */
export function createWs3aTestCampaign(): CampaignPack {
  return {
    manifest: {
      schemaVersion: "0.1.0",
      id: "ws3a-test-campaign",
      name: "WS-3A Synthetic Test Campaign",
      version: "0.1.0",
      engineVersion: "^0.1.0",
      license: "MIT",
      defaultPlayerRole: "insurgent",
      playableRoles: ["insurgent", "hegemony"],
      paths: {
        galaxy: "data/galaxy",
        factions: "data/factions",
        characters: "data/characters",
        missions: "data/missions",
        events: "data/events",
        units: "data/units",
        scenarios: "data/scenarios",
        possessions: "data/possessions",
      },
    },
    galaxy: {
      systems: [
        {
          id: "sys_alpha",
          name: "Alpha System",
          planets: [
            {
              id: "planet_01",
              name: "Planet One",
              earlyStart: 1,
              lateStart: -2,
              defaultPdbLevel: 2,
              environs: [
                {
                  id: "env_01_urban",
                  name: "Metro Core",
                  environType: "urban",
                  actionSection: "urban",
                  size: 3,
                  resourceRating: 3,
                  coupRating: 2,
                  speciesTags: ["sp_civic"],
                  creatureId: null,
                },
                {
                  id: "env_01_wild",
                  name: "Outer Basin",
                  environType: "wild",
                  actionSection: "wild",
                  size: 2,
                  resourceRating: 2,
                  coupRating: null,
                  speciesTags: ["sp_wild"],
                  creatureId: null,
                },
              ],
            },
            {
              id: "planet_02",
              name: "Planet Two",
              earlyStart: 0,
              lateStart: -2,
              lateStartInsurgentControlled: true,
              defaultPdbLevel: 1,
              environs: [
                {
                  id: "env_02_spec",
                  name: "Deep Caverns",
                  environType: "subterranean",
                  actionSection: "special",
                  size: 2,
                  resourceRating: 2,
                  coupRating: 1,
                  speciesTags: ["sp_deep"],
                  creatureId: null,
                },
                {
                  id: "env_02_urban",
                  name: "Port District",
                  environType: "urban",
                  actionSection: "urban",
                  size: 2,
                  resourceRating: 2,
                  coupRating: null,
                  speciesTags: ["sp_civic"],
                  creatureId: null,
                },
              ],
            },
          ],
        },
      ],
      speciesProfiles: [],
      creatures: [],
      sentryFallbacks: { one: "sentry_1", two: "sentry_2" },
    },
    factions: {
      factions: [
        {
          role: "insurgent",
          name: "Insurgents",
          pdbRepairParity: "odd",
          unitPoolLimits: {},
          theme: { primaryHex: "#F0A43A", accentHex: "#EDF2F5" },
        },
        {
          role: "hegemony",
          name: "Hegemony",
          pdbRepairParity: "even",
          unitPoolLimits: {},
          theme: { primaryHex: "#74B4FF", accentHex: "#EDF2F5" },
        },
      ],
    },
    characters: [
      {
        id: "op_ins_pilot",
        name: "Insurgent Pilot",
        role: "insurgent",
        combat: 4,
        endurance: 4,
        intelligence: 2,
        leadership: 2,
        diplomacy: 1,
        navigation: 2,
      },
      {
        id: "op_ins_nav0",
        name: "Insurgent Ground Agent",
        role: "insurgent",
        combat: 3,
        endurance: 3,
        intelligence: 3,
        leadership: 1,
        diplomacy: 2,
        navigation: 0,
      },
      {
        id: "op_ins_reserve",
        name: "Insurgent Reserve",
        role: "insurgent",
        combat: 2,
        endurance: 3,
        intelligence: 2,
        leadership: 0,
        diplomacy: 1,
        navigation: 1,
      },
      {
        id: "op_heg_elite",
        name: "Hegemony Elite Officer",
        role: "hegemony",
        combat: 4,
        endurance: 4,
        intelligence: 2,
        leadership: 2,
        diplomacy: 1,
        navigation: 2,
        eliteOfficer: true,
        signatureTransportId: "tr_heg_excl",
      },
      {
        id: "op_heg_cmd",
        name: "Hegemony Commander",
        role: "hegemony",
        combat: 3,
        endurance: 3,
        intelligence: 2,
        leadership: 1,
        diplomacy: 1,
        navigation: 1,
      },
    ],
    units: [
      {
        id: "u_heg_militia",
        name: "Hegemony Militia",
        role: "hegemony",
        category: "militia",
        environCombat: 1,
        spaceCombat: 0,
        mobile: false,
        hiddenStrength: false,
        forcePointCost: 1,
        availableTiers: ["star_system"],
      },
      {
        id: "u_heg_patrol",
        name: "Hegemony Patrol",
        role: "hegemony",
        category: "patrol",
        environCombat: 1,
        spaceCombat: 2,
        mobile: true,
        hiddenStrength: true,
        forcePointCost: 2,
        availableTiers: ["star_system"],
      },
      {
        id: "u_heg_line",
        name: "Hegemony Line",
        role: "hegemony",
        category: "line",
        environCombat: 3,
        spaceCombat: 2,
        mobile: true,
        hiddenStrength: true,
        forcePointCost: 3,
        availableTiers: ["star_system"],
      },
      {
        id: "u_ins_urban_1",
        name: "Insurgent Urban Cell",
        role: "insurgent",
        category: "insurgent_garrison",
        environCombat: 1,
        spaceCombat: 0,
        mobile: false,
        hiddenStrength: false,
        environAffinity: "urban",
        forcePointCost: 1,
        availableTiers: ["star_system"],
      },
      {
        id: "u_ins_urban_2",
        name: "Insurgent Urban Mobile",
        role: "insurgent",
        category: "insurgent_mobile",
        environCombat: 2,
        spaceCombat: 1,
        mobile: true,
        hiddenStrength: false,
        environAffinity: "urban",
        forcePointCost: 2,
        availableTiers: ["star_system"],
      },
      {
        id: "u_ins_sub_2",
        name: "Insurgent Cavern Unit",
        role: "insurgent",
        category: "insurgent_mobile",
        environCombat: 2,
        spaceCombat: 1,
        mobile: true,
        hiddenStrength: false,
        environAffinity: "subterranean",
        forcePointCost: 2,
        availableTiers: ["star_system"],
      },
    ],
    missions: [],
    events: [
      {
        id: "card_01",
        urban: { letters: ["D"], event: { id: "ev_1", tags: [], targetScope: "environ", effects: [] } },
        special: { letters: ["R"], event: { id: "ev_2", tags: [], targetScope: "environ", effects: [] } },
        wild: { letters: ["S"], event: { id: "ev_3", tags: [], targetScope: "environ", effects: [] } },
      },
      {
        id: "card_02",
        urban: { letters: ["C"], event: { id: "ev_4", tags: [], targetScope: "environ", effects: [] } },
        special: { letters: ["I"], event: { id: "ev_5", tags: [], targetScope: "environ", effects: [] } },
        wild: { letters: ["F"], event: { id: "ev_6", tags: [], targetScope: "environ", effects: [] } },
      },
    ],
    possessions: {
      possessions: [
        {
          id: "pos_scanner",
          name: "Sensor Scanner",
          classificationByProfile: {
            faq: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
            as_printed: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
          },
          modes: [],
        },
      ],
      transports: [
        {
          id: "tr_ins_sloop",
          name: "Insurgent Sloop",
          role: "insurgent",
          maneuver: 2,
          passengers: 4,
          ownerOperativeId: "op_ins_pilot",
        },
        {
          id: "tr_ins_proto",
          name: "Prototype Craft",
          role: "insurgent",
          maneuver: 6,
          passengers: 5,
          ignorePilotNavCap: true,
          tags: ["prototype"],
        },
        {
          id: "tr_heg_excl",
          name: "Officer Exclusive Craft",
          role: "hegemony",
          maneuver: 4,
          passengers: 4,
          ownerOperativeId: "op_heg_elite",
          exclusivePilotId: "op_heg_elite",
        },
        {
          id: "tr_heg_std",
          name: "Standard Hegemony Craft",
          role: "hegemony",
          maneuver: 2,
          passengers: 4,
          reusableReplacementPool: true,
        },
      ],
    },
    scenarios: [
      {
        id: "scn_test_early",
        name: "Early Test Scenario",
        setupMode: "early_uprising",
        ruleset: DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
        turnLimit: 6,
        activeSystemIds: ["sys_alpha"],
        reserveOperativeIds: ["op_ins_reserve"],
        startingForces: {
          hegemony: {
            units: [
              { unitTemplateId: "u_heg_line", count: 2 },
              { unitTemplateId: "u_heg_militia", count: 1 },
            ],
            operativeIds: ["op_heg_elite", "op_heg_cmd"],
            transportIds: ["tr_heg_excl"],
          },
          insurgent: {
            units: [{ unitTemplateId: "u_ins_urban_2", count: 2 }],
            operativeIds: ["op_ins_pilot", "op_ins_nav0"],
            transportIds: ["tr_ins_sloop"],
            possessionIds: ["pos_scanner"],
          },
        },
        reinforcements: [
          {
            id: "reinf_heg_even",
            role: "hegemony",
            trigger: { kind: "on_turns", turns: [2] },
            unitTemplateId: "u_heg_line",
            count: 1,
            alternateIfPdbRepairedUnitTemplateId: "u_heg_patrol",
          },
          {
            id: "reinf_heg_reb",
            role: "hegemony",
            trigger: { kind: "on_planet_enters_rebellion", countPerOccurrence: 1 },
            unitTemplateId: "u_heg_patrol",
            count: 1,
          },
        ],
        victorySchedule: {
          vpThreshold: 12,
          insurgentControlledPlanet: 9,
          rebellionPlanet: 6,
          unrestNonRebellionPlanet: 3,
          patrioticPlanet: -2,
          killedEnemyOperative: 1,
          killedFriendlyOperative: -1,
          capturedEnemyOperative: 2,
          capturedFriendlyOperative: -2,
          insurgentIntelObjective: 1,
          hegemonyIntelObjective: -1,
        },
        instantVictory: {
          insurgent: { kind: "all_planets_controlled", role: "insurgent" },
          hegemony: {
            kind: "min_operatives_neutralized",
            targetRole: "insurgent",
            count: "all",
          },
        },
      },
      {
        id: "scn_test_late",
        name: "Late Test Scenario",
        setupMode: "late_uprising",
        ruleset: DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
        turnLimit: 7,
        activeSystemIds: ["sys_alpha"],
        planetOverrides: {
          planet_01: { pdbLevel: 1, pdbStatus: "down" },
        },
        startingForces: {
          hegemony: {
            units: [{ unitTemplateId: "u_heg_line", count: 1 }],
            operativeIds: ["op_heg_elite"],
            transportIds: ["tr_heg_excl"],
          },
          insurgent: {
            units: [{ unitTemplateId: "u_ins_sub_2", count: 1 }],
            operativeIds: ["op_ins_pilot"],
            transportIds: ["tr_ins_sloop"],
            possessionIds: [],
          },
        },
        reinforcements: [],
        victorySchedule: {
          vpThreshold: 10,
          insurgentControlledPlanet: 9,
          rebellionPlanet: 6,
          unrestNonRebellionPlanet: 3,
          patrioticPlanet: -2,
          killedEnemyOperative: 1,
          killedFriendlyOperative: -1,
          capturedEnemyOperative: 2,
          capturedFriendlyOperative: -2,
          insurgentIntelObjective: 1,
          hegemonyIntelObjective: -1,
        },
        instantVictory: {
          insurgent: { kind: "any_planet_controlled", role: "insurgent" },
          hegemony: { kind: "all_planets_controlled", role: "hegemony" },
        },
      },
    ],
  };
}

export function createWs3aTestHarness(
  scenarioId = "scn_test_early",
  seed: string | number = 42,
  rulesetConfig = DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
) {
  const campaign = createWs3aTestCampaign();
  const ruleset = compileRuleset(rulesetConfig);
  const context: RuleContext = { ruleset, campaign };
  const kernel = composeRulesKernel(
    [ws3aDomainModule, createMockDomainModuleB()],
    context,
    createMockIntentKernel(),
  );
  const services: HandlerServices = {
    context,
    profiles: kernel.profiles,
    modifiers: kernel.modifiers,
  };
  const state = createStarSystemGameState({
    campaign,
    scenarioId,
    seed,
    rulesetConfig,
  });
  return { campaign, ruleset, context, kernel, services, state };
}
