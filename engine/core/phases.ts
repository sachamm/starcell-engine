export type StarSystemPhase =
  | "setup"
  | "turn_start_heal"
  | "movement"
  | "reaction"
  | "military_combat"
  | "search"
  | "mission"
  | "turn_end_heal"
  | "interphase"
  | "game_over";

export type ProvincePhase =
  | "setup_purchase_deploy"
  | "setup_characters_possessions"
  | "setup_hq_select"
  | "reinforcements_and_fp"
  | "active_healing"
  | "interplanetary_movement"
  | "stationary_interception"
  | "space_combat"
  | "hq_transit_init"
  | "character_movement"
  | "surface_movement_and_landings"
  | "enemy_reaction"
  | "environ_military_combat"
  | "orbit_reorganization"
  | "opposing_search"
  | "active_missions"
  | "end_of_player_turn"
  | "control_checkpoint_recheck"
  | "control_checkpoint_cleanup"
  | "control_checkpoint_victory"
  | "control_checkpoint_cooldown"
  | "game_over";

export type GalacticPhase =
  | "galactic_event"
  | "resource_administration"
  | "strategic_assignment"
  | "mid_turn_checkpoint"
  | "end_of_turn_checkpoint";
