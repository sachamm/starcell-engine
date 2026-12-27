/**
 * Semantic identifier types and foundational domain enums shared across schemas, core, rules, AI, and UI.
 */

export type EntityId = string;
export type SemVer = string;

export type SystemId = EntityId;
export type PlanetId = EntityId;
export type EnvironId = EntityId;
export type OperativeId = EntityId;
export type UnitId = EntityId;
export type UnitTemplateId = EntityId;
export type PossessionId = EntityId;
export type TransportId = EntityId;
export type MissionId = EntityId;
export type CardId = EntityId;
export type CreatureId = EntityId;
export type SpeciesId = EntityId;
export type ScenarioId = EntityId;
export type PromptId = EntityId;
export type EventId = EntityId;
export type GrantId = EntityId;

export type Role = "insurgent" | "hegemony";

export type EnvironType =
  | "urban"
  | "wild"
  | "liquid"
  | "subterranean"
  | "fire"
  | "air";

export type ActionDeckSection = "urban" | "wild" | "special";

/**
 * Hegemony-signed numeric loyalty level:
 * +2 patriotic, +1 loyal, 0 neutral, -1 dissent, -2 unrest.
 */
export type LoyaltyLevel = -2 | -1 | 0 | 1 | 2;

export type PlanetControlState =
  | "hegemony_controlled"
  | "rebellion"
  | "insurgent_controlled"
  | "rebellion_stopped";

export type ActualController = Role | "neither";

export type PdbLevel = 0 | 1 | 2;
export type PdbStatus = "up" | "down";

export type CombatMode = "hand_to_hand" | "firefight";
export type CombatObjective = "kill" | "capture";

export type StarSystemMissionCode =
  | "A"
  | "B"
  | "C"
  | "D"
  | "F"
  | "G"
  | "I"
  | "P"
  | "R"
  | "S"
  | "T";

export type ExtendedMissionCode = "E" | "H" | "J" | "Q";
export type MissionCode = StarSystemMissionCode | ExtendedMissionCode;

export type StackLane = "military_stack" | "mission_stack";
