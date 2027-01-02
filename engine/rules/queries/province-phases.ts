import type { StarSystemPhase, ProvincePhase, GalacticPhase } from "../../core/phases.js";

type Phase = StarSystemPhase | ProvincePhase | GalacticPhase;
type ActivationPhase = "movement" | "search" | "mission" | "none";

const activation: Record<Phase, ActivationPhase> = {
  setup: "none",
  turn_start_heal: "movement",
  movement: "movement",
  reaction: "movement",
  military_combat: "movement",
  search: "search",
  mission: "mission",
  turn_end_heal: "mission",
  interphase: "none",
  game_over: "none",
  setup_purchase_deploy: "none",
  setup_characters_possessions: "none",
  setup_hq_select: "none",
  reinforcements_and_fp: "none",
  active_healing: "movement",
  interplanetary_movement: "movement",
  stationary_interception: "movement",
  space_combat: "movement",
  hq_transit_init: "movement",
  character_movement: "movement",
  surface_movement_and_landings: "movement",
  enemy_reaction: "movement",
  environ_military_combat: "movement",
  orbit_reorganization: "movement",
  opposing_search: "search",
  active_missions: "mission",
  end_of_player_turn: "none",
  control_checkpoint_recheck: "none",
  control_checkpoint_cleanup: "none",
  control_checkpoint_victory: "none",
  control_checkpoint_cooldown: "none",
  galactic_event: "none",
  resource_administration: "none",
  strategic_assignment: "none",
  mid_turn_checkpoint: "none",
  end_of_turn_checkpoint: "none",
};

export function activationPhaseOf(phase: string): ActivationPhase {
  return Object.hasOwn(activation, phase) ? activation[phase as Phase] : "none";
}
