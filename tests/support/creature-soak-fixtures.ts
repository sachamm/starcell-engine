import type { CreatureDef } from "../../engine/core/campaign.js";

/**
 * Clean-room declarative CreatureDef soak fixtures exercising every advanced
 * schema behavior field (`growth`, `selfWoundColumn`, `attackWhen`, `maxRounds`,
 * `non_combat`, `oncePerGame`, `attackStat: "intelligence"`, `attackDicePerRound`,
 * `surpriseShift`, `breakOff`, `fixedColumn`, `defendersCanFightBack`,
 * `autoWoundsPerRound`, `strengthDeltaPerWound`, `woundsIgnoredForStrength`,
 * `strengthReducedByGroupStat`, `target`, `onEncounter`, `onDefeated`, `onSurvivesRound`).
 */
export const CREATURE_SOAK_FIXTURES: readonly CreatureDef[] = [
  {
    id: "cr_swarm_grower",
    name: "Spore Swarm",
    attackStat: "combat",
    combat: 4,
    endurance: 4,
    combatMode: "hand_to_hand",
    breakOff: "normal",
    growth: {
      fromRound: 2,
      everyRounds: 1,
      strength: 2,
      endurance: 1,
    },
    onDefeated: [{ kind: "modify_bonus_draws", delta: 1, target: "mission_group" }],
  },
  {
    id: "cr_psychic_stalker",
    name: "Neural Stalker",
    attackStat: "intelligence",
    combat: 6,
    endurance: 5,
    combatMode: "hand_to_hand",
    surpriseShift: 2,
    breakOff: "not_first_round",
    breakOffModifier: -1,
    selfWoundColumn: 0,
    strengthReducedByGroupStat: "intelligence",
  },
  {
    id: "cr_armored_behemoth",
    name: "Crustal Behemoth",
    attackStat: "combat",
    combat: 9,
    endurance: 8,
    combatMode: "hand_to_hand",
    attackWhen: { kind: "environ_type_in", types: ["subterranean", "wild"] },
    attackDicePerRound: 2,
    breakOff: "never",
    maxRounds: 3,
    woundsReduceStrength: true,
    strengthDeltaPerWound: 1,
    woundsIgnoredForStrength: 2,
    oncePerGame: true,
    onSurvivesRound: [
      {
        round: 3,
        effects: [{ kind: "abort_mission", targetMissionCodes: "all_in_group" }],
      },
    ],
  },
  {
    id: "cr_hazard_storm",
    name: "Ion Maelstrom",
    attackStat: "combat",
    combat: 0,
    endurance: 1,
    combatMode: "non_combat",
    breakOff: "never",
    target: "transport",
    onEncounter: [
      {
        kind: "damage_transport",
        target: "mission_group_transport",
        severity: "damaged",
      },
    ],
  },
  {
    id: "cr_ambush_snatcher",
    name: "Canopy Snatcher",
    attackStat: "combat",
    combat: 5,
    endurance: 3,
    combatMode: "firefight",
    fixedColumn: 2,
    defendersCanFightBack: false,
    autoWoundsPerRound: 1,
    breakOff: "normal",
    maxRounds: 2,
    target: "seize_random_one",
  },
];
