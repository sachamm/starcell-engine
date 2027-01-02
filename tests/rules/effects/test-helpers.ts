import type { CampaignPack } from "../../../engine/core/campaign.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../../engine/core/config.js";
import { createRng } from "../../../engine/core/rng.js";
import type { GameState, StarSystemBoardState } from "../../../engine/core/state.js";
import type { HandlerServices, RuleContext } from "../../../engine/rules/contracts.js";
import { composeRulesKernel } from "../../../engine/rules/compose.js";
import { createIntentKernel } from "../../../engine/rules/legal/index.js";
import { ws3bDomainModule } from "../../../engine/rules/missions/module.js";
import { createMockDomainModuleA } from "../../fixtures/mock-kernels/index.js";

export function createTestCampaign(): CampaignPack {
  return {
    manifest: {
      schemaVersion: "0.1.0",
      id: "ws3b-test-campaign",
      name: "WS-3B Synthetic Test Campaign",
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
              name: "Alpha Prime",
              earlyStart: 1,
              lateStart: -1,
              defaultPdbLevel: 1,
              environs: [
                {
                  id: "env_urban",
                  name: "Spire",
                  environType: "urban",
                  actionSection: "urban",
                  size: 3,
                  resourceRating: 2,
                  coupRating: 1,
                  speciesTags: ["species_civic"],
                  creatureId: null,
                },
                {
                  id: "env_wild",
                  name: "Wilds",
                  environType: "wild",
                  actionSection: "wild",
                  size: 2,
                  resourceRating: 1,
                  coupRating: null,
                  speciesTags: ["species_wild"],
                  creatureId: "creature_stalker",
                },
              ],
            },
          ],
        },
      ],
      speciesProfiles: [
        { id: "species_civic", name: "Civic Guard", combat: 5, endurance: 4, combatMode: "hand_to_hand" },
        { id: "species_wild", name: "Wild Clan", combat: 7, endurance: 5, combatMode: "firefight" },
      ],
      creatures: [
        {
          id: "creature_stalker",
          name: "Void Stalker",
          attackStat: "combat",
          combat: 6,
          endurance: 4,
          combatMode: "hand_to_hand",
          breakOff: "normal",
          growth: { fromRound: 2, everyRounds: 1, strength: 1, endurance: 1 },
          selfWoundColumn: 4,
          maxRounds: 3,
        },
        {
          id: "creature_noncombat",
          name: "Spore Cloud",
          attackStat: "combat",
          combat: 0,
          endurance: 1,
          combatMode: "non_combat",
          breakOff: "never",
          oncePerGame: true,
          onEncounter: [{ kind: "wound_operative", target: "active_actor", wounds: 1, chooser: "owner" }],
        },
        {
          id: "sentry_1",
          name: "Security Drone",
          attackStat: "combat",
          combat: 4,
          endurance: 2,
          combatMode: "hand_to_hand",
          breakOff: "normal",
        },
        {
          id: "sentry_2",
          name: "Heavy Drone Pair",
          attackStat: "combat",
          combat: 7,
          endurance: 4,
          combatMode: "hand_to_hand",
          breakOff: "normal",
        },
      ],
      sentryFallbacks: { one: "sentry_1", two: "sentry_2" },
    },
    factions: {
      factions: [
        {
          role: "insurgent",
          name: "Insurgent",
          pdbRepairParity: "odd",
          unitPoolLimits: { u_ins_gar: 6, u_ins_mob: 6 },
          theme: { primaryHex: "#F0A43A", accentHex: "#EDF2F5" },
        },
        {
          role: "hegemony",
          name: "Hegemony",
          pdbRepairParity: "even",
          unitPoolLimits: { u_heg_mil: 6, u_heg_pat: 4, u_heg_line: 4 },
          theme: { primaryHex: "#74B4FF", accentHex: "#EDF2F5" },
        },
      ],
    },
    characters: [
      {
        id: "op_ins_1",
        name: "Agent One",
        role: "insurgent",
        combat: 4,
        endurance: 4,
        intelligence: 3,
        leadership: 2,
        diplomacy: 2,
        navigation: 2,
        traits: [
          {
            id: "trait_medic",
            label: "Field Medic",
            boostable: false,
            trigger: "turn_start",
            effects: [{ kind: "heal_operatives", scope: "same_stack", amount: "all" }],
          },
        ],
      },
      {
        id: "op_ins_2",
        name: "Agent Two",
        role: "insurgent",
        combat: 0,
        endurance: 3,
        intelligence: 1,
        leadership: 0,
        diplomacy: 1,
        navigation: 0,
      },
      {
        id: "op_ins_reserve",
        name: "Reserve Scout",
        role: "insurgent",
        combat: 3,
        endurance: 3,
        intelligence: 2,
        leadership: 1,
        diplomacy: 1,
        navigation: 1,
        signatureTransportId: "tr_ins_1",
      },
      {
        id: "op_heg_1",
        name: "Director One",
        role: "hegemony",
        combat: 4,
        endurance: 4,
        intelligence: 3,
        leadership: 2,
        diplomacy: 2,
        navigation: 2,
        eliteOfficer: true,
      },
      {
        id: "op_heg_2",
        name: "Director Two",
        role: "hegemony",
        combat: 2,
        endurance: 3,
        intelligence: 2,
        leadership: 1,
        diplomacy: 1,
        navigation: 1,
      },
    ],
    units: [
      {
        id: "u_heg_mil",
        name: "Static Militia",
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
        id: "u_heg_pat",
        name: "Patrol Squad",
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
        name: "Line Regiment",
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
        id: "u_ins_gar",
        name: "Urban Militia",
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
        id: "u_ins_mob",
        name: "Urban Guerrilla",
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
    ],
    missions: [
      {
        id: "mis_ins_S",
        code: "S",
        role: "insurgent",
        name: "Sabotage",
        allowedForCamp: true,
        minLetters: 1,
        maxLetters: 2,
        multiLetterBehavior: "bank_or_continue",
        assignPrerequisites: [
          {
            kind: "any_of",
            conditions: [
              { kind: "base_state", owner: "opponent", status: "up" },
              { kind: "enemy_present_in_environ", unitKind: "military" },
            ],
          },
        ],
        bonusDrawFormula: { terms: [{ kind: "constant", value: 0 }] },
        outcomesByLetterCount: {
          "1": [{ kind: "set_pdb_status", owner: "opponent", status: "down" }],
          "2": [
            { kind: "set_pdb_status", owner: "opponent", status: "down" },
            { kind: "modify_pdb_level", owner: "opponent", delta: -1 },
          ],
        },
        availableTiers: ["star_system"],
      },
      {
        id: "mis_ins_D",
        code: "D",
        role: "insurgent",
        name: "Diplomacy",
        allowedForCamp: true,
        minLetters: 1,
        maxLetters: 2,
        multiLetterBehavior: "bank_or_continue",
        assignPrerequisites: [
          { kind: "planet_control_state", states: ["hegemony_controlled", "rebellion_stopped"] },
        ],
        bonusDrawFormula: {
          terms: [
            { kind: "max_group_stat", stat: "diplomacy", coefficient: 1 },
            { kind: "extra_operatives", coefficient: 1 },
            { kind: "actor_relative_loyalty", coefficient: 1 },
          ],
        },
        outcomesByLetterCount: {
          "1": [{ kind: "shift_loyalty", delta: 1, direction: "toward_actor", allowTriggerRebellion: false }],
          "2": [{ kind: "shift_loyalty", delta: 2, direction: "toward_actor", allowTriggerRebellion: false }],
        },
        availableTiers: ["star_system"],
      },
      {
        id: "mis_ins_R",
        code: "R",
        role: "insurgent",
        name: "Start Rebellion",
        allowedForCamp: false,
        minLetters: 1,
        maxLetters: 1,
        multiLetterBehavior: "immediate_single",
        assignPrerequisites: [
          { kind: "planet_control_state", states: ["hegemony_controlled", "rebellion_stopped"] },
          {
            kind: "any_of",
            conditions: [
              { kind: "planet_loyalty_in", levels: [-2] },
              { kind: "co_assigned_mission_can_reach_loyalty", codes: ["D", "C"], level: -2 },
            ],
          },
        ],
        bonusDrawFormula: { terms: [{ kind: "constant", value: 0 }] },
        outcomesByLetterCount: { "1": [{ kind: "start_rebellion" }] },
        availableTiers: ["star_system"],
      },
      {
        id: "mis_heg_R",
        code: "R",
        role: "hegemony",
        name: "Stop Rebellion",
        allowedForCamp: false,
        minLetters: 2,
        maxLetters: 2,
        multiLetterBehavior: "bank_or_continue",
        assignPrerequisites: [
          { kind: "planet_control_state", states: ["rebellion", "insurgent_controlled"] },
        ],
        bonusDrawFormula: { terms: [{ kind: "constant", value: 0 }] },
        outcomesByLetterCount: { "2": [{ kind: "stop_rebellion" }] },
        availableTiers: ["star_system"],
      },
      {
        id: "mis_ins_C",
        code: "C",
        role: "insurgent",
        name: "Coup",
        allowedForCamp: true,
        minLetters: 1,
        maxLetters: 4,
        multiLetterBehavior: "bank_or_continue",
        assignPrerequisites: [
          { kind: "has_coup_rating", expected: true },
          { kind: "has_coup_marker", expected: false },
          { kind: "planet_control_state", states: ["hegemony_controlled", "rebellion_stopped"] },
          {
            kind: "any_of",
            conditions: [
              { kind: "actor_kind", is: "camp" },
              { kind: "group_any_min_stat", stat: "intelligence", min: 2, useEffective: false },
            ],
          },
        ],
        bonusDrawFormula: {
          terms: [
            { kind: "max_group_stat", stat: "leadership", coefficient: 1 },
            { kind: "environ_coup_rating", coefficient: 1 },
          ],
        },
        outcomesByLetterCount: {
          "1": [{ kind: "shift_loyalty", delta: 1, direction: "toward_actor", allowTriggerRebellion: false, placeCoupMarker: true }],
        },
        availableTiers: ["star_system"],
      },
      {
        id: "mis_heg_I",
        code: "I",
        role: "hegemony",
        name: "Gather Information",
        allowedForCamp: false,
        minLetters: 1,
        maxLetters: 2,
        multiLetterBehavior: "immediate_single",
        assignPrerequisites: [],
        bonusDrawFormula: { terms: [{ kind: "max_group_stat", stat: "intelligence", coefficient: 1 }] },
        outcomesByLetterCount: {
          "1": [
            { kind: "reveal_enemy_military", scope: "planet", duration: "turn" },
            { kind: "detect_operatives", scope: "enemy_on_planet" },
          ],
          "2": [
            { kind: "reveal_enemy_military", scope: "planet", duration: "turn" },
            { kind: "detect_operatives", scope: "enemy_on_planet" },
            { kind: "set_intel_objective" },
          ],
        },
        availableTiers: ["star_system"],
      },
      {
        id: "mis_ins_A",
        code: "A",
        role: "insurgent",
        name: "Assassination",
        allowedForCamp: false,
        minLetters: 1,
        maxLetters: 1,
        multiLetterBehavior: "immediate_single",
        assignPrerequisites: [{ kind: "detected_enemy_operative_present", scope: "environ" }],
        bonusDrawFormula: { terms: [{ kind: "max_group_stat", stat: "intelligence", coefficient: 1 }] },
        outcomesByLetterCount: {
          "1": [{ kind: "kill_operatives", scope: "designated_target", count: 1, chooser: "phasing" }],
        },
        onFailureEffects: [
          {
            kind: "roll_table",
            die: "d6",
            rows: [
              { from: 1, to: 3, effects: [] },
              { from: 4, to: 5, effects: [{ kind: "capture_mission_group", requireEnemyPresenceInEnviron: true }] },
              { from: 6, to: 6, effects: [{ kind: "kill_operatives", scope: "mission_group", count: "all", chooser: "phasing" }] },
            ],
          },
        ],
        availableTiers: ["star_system"],
      },
    ],
    events: [
      {
        id: "card_01",
        urban: {
          letters: ["D", "R"],
          event: { id: "evt_noop", tags: [], targetScope: "environ", effects: [] },
        },
        special: {
          letters: ["S"],
          event: { id: "evt_noop", tags: [], targetScope: "environ", effects: [] },
        },
        wild: {
          letters: ["R"],
          event: { id: "evt_noop", tags: [], targetScope: "environ", effects: [] },
        },
      },
      {
        id: "card_02",
        urban: {
          letters: ["I"],
          event: {
            id: "abort_diplomacy_loyalty",
            tags: ["abort_diplomacy"],
            onlyIfMissionCodesActive: ["D"],
            targetScope: "matching_mission_groups",
            effects: [
              { kind: "abort_mission", targetMissionCodes: ["D"] },
              { kind: "shift_loyalty", delta: 1, direction: "toward_opponent", allowTriggerRebellion: false },
            ],
          },
        },
        special: {
          letters: ["I"],
          event: { id: "evt_noop", tags: [], targetScope: "environ", effects: [] },
        },
        wild: {
          letters: ["C"],
          event: { id: "evt_noop", tags: [], targetScope: "environ", effects: [] },
        },
      },
    ],
    possessions: {
      possessions: [
        {
          id: "synth_shield",
          name: "Energy Barrier",
          classificationByProfile: {
            faq: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
            as_printed: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
          },
          modes: [
            {
              id: "passive_shield",
              label: "Shield",
              trigger: "on_character_combat",
              durability: { kind: "permanent" },
              effects: [
                {
                  kind: "modify_stat",
                  stat: "wound_reduction",
                  delta: 1,
                  combatSide: "any",
                  appliesTo: "owner_force",
                  stage: "before_firefight_multiplier",
                  duration: "combat",
                },
              ],
            },
          ],
        },
        {
          id: "synth_scrambler",
          name: "Signal Scrambler",
          classificationByProfile: {
            faq: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
            as_printed: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
          },
          modes: [
            {
              id: "hide_boost",
              label: "Hide +4",
              trigger: "on_search_attempt",
              durability: { kind: "breakdown", failOn: [3, 4, 5, 6], rollCadence: "per_use", effectStillApplies: true, returnToDeck: true },
              effects: [
                { kind: "modify_stat", stat: "hiding", delta: 4, appliesAgainstMultipleSearchers: true, appliesTo: "owner", duration: "phase" },
              ],
            },
            {
              id: "halve_residents",
              label: "Halve Residents",
              trigger: "on_character_combat",
              durability: { kind: "breakdown", failOn: [3, 4, 5, 6], rollCadence: "per_use", effectStillApplies: true, returnToDeck: true },
              effects: [{ kind: "scale_stat", target: "hostile_residents_combat", numerator: 1, denominator: 2, rounding: "down" }],
            },
          ],
        },
        {
          id: "synth_droid",
          name: "Protocol Droid",
          classificationByProfile: {
            faq: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
            as_printed: { kind: "companion", countsAsPassenger: true, countsForHidingPenalty: false, maxPerOperative: 1 },
          },
          modes: [
            {
              id: "passive_dip",
              label: "Diplomacy +1",
              trigger: "passive",
              durability: { kind: "permanent" },
              effects: [{ kind: "modify_stat", stat: "diplomacy", delta: 1, appliesTo: "owner", duration: "passive" }],
            },
          ],
        },
        {
          id: "synth_cache",
          name: "Valuables Cache",
          classificationByProfile: {
            faq: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
            as_printed: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
          },
          modes: [
            {
              id: "claim_ship",
              label: "Buy Ship",
              trigger: "on_activated_use",
              activationWindows: [{ turn: "actor", phase: "movement" }, { turn: "actor", phase: "mission" }],
              durability: { kind: "single_use", returnToDeck: true },
              effects: [{ kind: "claim_transport", excludeTags: ["prototype"] }],
            },
          ],
        },
        {
          id: "synth_bodyguard",
          name: "Guard Automaton",
          classificationByProfile: {
            faq: { kind: "companion", countsAsPassenger: true, countsForHidingPenalty: false, maxPerOperative: 1 },
            as_printed: { kind: "companion", countsAsPassenger: true, countsForHidingPenalty: false, maxPerOperative: 1 },
          },
          modes: [
            {
              id: "defend_combat",
              label: "+2 Defend",
              trigger: "on_character_combat",
              durability: { kind: "breakdown", failOn: [6], rollCadence: "per_combat", effectStillApplies: true, returnToDeck: true },
              effects: [{ kind: "modify_stat", stat: "combat", delta: 2, combatSide: "defender", appliesTo: "owner", duration: "combat" }],
            },
          ],
        },
        {
          id: "synth_disruptor",
          name: "Disruptor Bot",
          classificationByProfile: {
            faq: { kind: "companion", countsAsPassenger: true, countsForHidingPenalty: false, maxPerOperative: 1 },
            as_printed: { kind: "companion", countsAsPassenger: true, countsForHidingPenalty: false, maxPerOperative: 1 },
          },
          modes: [
            {
              id: "disable_enemy",
              label: "Disable Detected Enemy",
              trigger: "on_activated_use",
              durability: { kind: "breakdown", failOn: [5, 6], rollCadence: "per_use", effectStillApplies: true, returnToDeck: true, usesPerPhase: 1 },
              effects: [
                {
                  kind: "disable_enemy_operative",
                  targetFilter: { detected: true, samePlanet: true },
                  duration: "phase",
                  soleCombatantRule: "victor_choice_capture_or_kill",
                },
              ],
            },
          ],
        },
      ],
      transports: [
        { id: "tr_ins_1", name: "Courier", role: "insurgent", maneuver: 4, passengers: 4 },
        { id: "tr_ins_proto", name: "Prototype", role: "insurgent", maneuver: 6, passengers: 5, ignorePilotNavCap: true, tags: ["prototype"] },
        { id: "tr_heg_std", name: "Standard Craft", role: "hegemony", maneuver: 2, passengers: 4, reusableReplacementPool: true },
        { id: "tr_heg_excl", name: "Exclusive Craft", role: "hegemony", maneuver: 4, passengers: 4, exclusivePilotId: "op_heg_1" },
      ],
    },
    scenarios: [
      {
        id: "scn_test",
        name: "Test Scenario",
        setupMode: "early_uprising",
        ruleset: DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
        turnLimit: 6,
        activeSystemIds: ["sys_alpha"],
        startingForces: {
          hegemony: {
            units: [{ unitTemplateId: "u_heg_mil", count: 2 }],
            operativeIds: ["op_heg_1", "op_heg_2"],
            transportIds: ["tr_heg_excl"],
          },
          insurgent: {
            units: [{ unitTemplateId: "u_ins_gar", count: 1 }],
            operativeIds: ["op_ins_1", "op_ins_2"],
            transportIds: [],
            possessionIds: ["synth_shield", "synth_scrambler", "synth_droid"],
          },
        },
        reinforcements: [],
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
        instantVictory: {},
      },
    ],
  };
}

export function createStrictProvinceTestCampaign(): CampaignPack {
  const base = createTestCampaign();
  const baseScn = base.scenarios[0]!;
  return {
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
                name: "Hidden District",
                environType: "urban" as const,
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
    factions: {
      factions: base.factions.factions.map(faction => ({
        ...faction, provinceUnitPoolLimits: faction.unitPoolLimits,
      })),
    },
    scenarios: [{
      ...baseScn,
      id: "scn_syn_province",
      turnLimit: 4,
      activeProvinceIds: ["prov_alpha"],
      ruleset: { ...baseScn.ruleset, tier: "province", hqMode: "relocatable_extension" },
      provinceSetup: {
        recurringFpSchedule: { mode: "controlled_planet_fp_sum" },
        insurgentZeroControlledStartPolicy: "reject",
      },
      planetOverrides: { planet_hq_site: { controlState: "insurgent_controlled" } },
      startingForcePoints: { hegemony: 0, insurgent: 0 },
      victorySchedule: { ...baseScn.victorySchedule, vpThreshold: 2 },
      victoryConditionAst: {
        terminalPrecedence: ["deadline"],
        instantPredicates: [],
        endOfGameScoring: {
          id: "deadline", evaluationWindow: "end_of_game_turn", turnDeadline: 4,
          tieBreaker: "hegemony", deadlineScoreThreshold: { role: "insurgent", minScore: 2 },
          schedules: [{
            scoringRole: "insurgent", metric: "planets_in_control_state", weight: 1,
            controlStates: ["insurgent_controlled"], subject: { kind: "all_planets" },
          }],
        },
      },
    }],
  };
}

export function createTestRuleContext(overrides?: Partial<RuleContext["ruleset"]["config"]["corrections"]>): RuleContext {
  const campaign = createTestCampaign();
  return {
    campaign,
    ruleset: {
      config: {
        ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
        corrections: {
          ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections,
          ...overrides,
        },
      },
      capabilities: {
        spaceMovement: false,
        spaceCombat: false,
        forcePointEconomy: false,
        secretBaseRelocation: false,
        provincialEvents: false,
        galacticAtrocity: false,
      },
      fingerprint: "test-ruleset-fp",
    },
  };
}

export function createTestGameState(boardOverrides?: Partial<StarSystemBoardState>): GameState {
  const board: StarSystemBoardState = {
    activeTurnPhase: "mission",
    turnLimit: 6,
    planets: {
      planet_01: {
        id: "planet_01",
        controlState: "hegemony_controlled",
        loyalty: 1,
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
      env_wild: {
        id: "env_wild",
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
      u_h1: { id: "u_h1", templateId: "u_heg_mil", role: "hegemony", environId: "env_urban", status: "on_map", originEnvironId: "env_urban", movedThisSegment: false, reactedThisSegment: false, revealed: true },
      u_h2: { id: "u_h2", templateId: "u_heg_pat", role: "hegemony", environId: "env_urban", status: "on_map", originEnvironId: "env_urban", movedThisSegment: false, reactedThisSegment: false, revealed: false },
      u_i1: { id: "u_i1", templateId: "u_ins_gar", role: "insurgent", environId: "env_urban", status: "on_map", originEnvironId: "env_urban", movedThisSegment: false, reactedThisSegment: false, revealed: true },
    },
    operatives: {
      op_ins_1: { id: "op_ins_1", role: "insurgent", environId: "env_urban", lane: "mission_stack", wounds: 0, detected: true, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false, guardedById: null, transportId: null, activeModifiers: [] },
      op_ins_2: { id: "op_ins_2", role: "insurgent", environId: "env_urban", lane: "mission_stack", wounds: 0, detected: true, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false, guardedById: null, transportId: null, activeModifiers: [] },
      op_ins_reserve: { id: "op_ins_reserve", role: "insurgent", environId: null, lane: "reserve", wounds: 0, detected: false, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false, guardedById: null, transportId: null, activeModifiers: [] },
      op_heg_1: { id: "op_heg_1", role: "hegemony", environId: "env_urban", lane: "military_stack", wounds: 0, detected: false, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false, guardedById: null, transportId: "tr_heg_excl", activeModifiers: [] },
      op_heg_2: { id: "op_heg_2", role: "hegemony", environId: "env_urban", lane: "mission_stack", wounds: 0, detected: true, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false, guardedById: null, transportId: null, activeModifiers: [] },
    },
    possessions: {
      synth_shield: { id: "synth_shield", zone: "owned", ownerOperativeId: "op_ins_1", confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null },
      synth_scrambler: { id: "synth_scrambler", zone: "owned", ownerOperativeId: "op_ins_1", confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null },
      synth_droid: { id: "synth_droid", zone: "owned", ownerOperativeId: "op_ins_1", confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null },
      synth_cache: { id: "synth_cache", zone: "owned", ownerOperativeId: "op_ins_2", confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null },
      synth_bodyguard: { id: "synth_bodyguard", zone: "owned", ownerOperativeId: "op_ins_1", confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null },
      synth_disruptor: { id: "synth_disruptor", zone: "owned", ownerOperativeId: "op_ins_1", confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null },
    },
    transports: {
      tr_ins_1: { id: "tr_ins_1", role: "insurgent", zone: "deck", environId: null, ownerOperativeId: null, damaged: false, movedThisSegment: false },
      tr_ins_proto: { id: "tr_ins_proto", role: "insurgent", zone: "deck", environId: null, ownerOperativeId: null, damaged: false, movedThisSegment: false },
      tr_heg_std: { id: "tr_heg_std", role: "hegemony", zone: "deck", environId: null, ownerOperativeId: null, damaged: false, movedThisSegment: false },
      tr_heg_excl: { id: "tr_heg_excl", role: "hegemony", zone: "on_map", environId: "env_urban", ownerOperativeId: "op_heg_1", damaged: false, movedThisSegment: false },
    },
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
    campaignId: "ws3b-test-campaign",
    scenarioId: "scn_test",
    revision: 1,
    turn: 1,
    phase: "mission",
    rng: createRng(12345),
    pendingDecisions: [],
    secretBase: { locationId: null, revealed: false },
    actionLog: [],
    board,
    activeTurnRole: "insurgent",
    actionDeck: {
      drawPile: ["card_01", "card_02"],
      discardPile: [],
      resolving: [],
      reservedBonusBatches: {},
    },
    events: [],
    revealGrants: [],
  };
}

export function createTestServices(ctx: RuleContext = createTestRuleContext()): HandlerServices {
  const kernel = composeRulesKernel([createMockDomainModuleA(), ws3bDomainModule], ctx, createIntentKernel());
  return {
    context: kernel.context,
    profiles: kernel.profiles,
    modifiers: kernel.modifiers,
  };
}
