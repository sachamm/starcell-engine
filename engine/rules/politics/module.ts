import type { DomainModule } from "../contracts.js";
import { lossAllocationFrameHandler } from "../military/loss-allocation.js";
import { militaryCombatFrameHandler } from "../military/military-combat.js";
import { militaryProfileProvider } from "../military/profiles.js";
import { defenseFireFrameHandler } from "../movement/defense-fire.js";
import { detectionFrameHandler } from "../movement/detection.js";
import { movementFrameHandler } from "../movement/movement.js";
import {
  defenseFireProfileProvider,
  detectionProfileProvider,
  movementProfileProvider,
} from "../movement/profiles.js";
import { reactionFrameHandler } from "../movement/reaction.js";
import { starSystemPhaseDriver } from "../phases.js";
import { politicsProfileProvider } from "./profiles.js";
import { rebellionCombatSequenceFrameHandler } from "./rebellion-combat.js";
import { rebellionSpawnFrameHandler } from "./rebellion-spawn.js";
import { stabilizationFrameHandler } from "./stabilization.js";

/**
 * WS-3A DomainModule registering all 9 WS-3A frame handlers, the Star System
 * PhaseDriver, and all 5 pure WS-3A ProfileProviders.
 * Zero runtime imports from WS-3B directories.
 */
export const ws3aDomainModule: DomainModule = Object.freeze({
  id: "ws3a-military-movement-politics",
  handlers: Object.freeze({
    movement: movementFrameHandler,
    detection: detectionFrameHandler,
    defense_fire: defenseFireFrameHandler,
    reaction: reactionFrameHandler,
    military_combat: militaryCombatFrameHandler,
    loss_allocation: lossAllocationFrameHandler,
    rebellion_spawn: rebellionSpawnFrameHandler,
    rebellion_combat_sequence: rebellionCombatSequenceFrameHandler,
    stabilization: stabilizationFrameHandler,
  }),
  profiles: Object.freeze({
    movement: movementProfileProvider,
    detection: detectionProfileProvider,
    defenseFire: defenseFireProfileProvider,
    military: militaryProfileProvider,
    politics: politicsProfileProvider,
  }),
  modifiers: Object.freeze([]),
  intentValidators: Object.freeze({}),
  phaseDriver: starSystemPhaseDriver,
});
