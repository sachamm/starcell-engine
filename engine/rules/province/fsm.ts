import type { HqMode } from "../../core/config.js";
import type { Role } from "../../core/ids.js";
import { decrementHqCooldown, resolveEndOfHegemonyTurnCheckpoint } from "../hq/relocatable.js";
import type { HqCheckpointInput, HqCheckpointResult, HqState } from "../hq/types.js";
import { getAuthoritativeForcePoints } from "./economy.js";
import type { ProvinceClock, ProvincePhase, ProvinceState, ProvinceTurnSlot } from "./types.js";

export interface PhaseRailEntry {
  readonly phase: ProvincePhase;
  readonly label: string;
}

/**
 * Authoritative Phase Rail labels for Province turns.
 * Per RULES_SPEC_T2 §1.2: displays static label `"HQ Transit Init"` unconditionally
 * whenever `hqMode === "relocatable_extension"`.
 */
export function getProvincePhaseRailLabels(
  hqMode: HqMode,
  turnSlot: ProvinceTurnSlot,
  allowStationaryOrbitalInterception = false,
): readonly PhaseRailEntry[] {
  const entries: PhaseRailEntry[] = [
    { phase: "reinforcements_and_fp", label: "Reinforcements and Force Points" },
    { phase: "active_healing", label: "Active Healing" },
    { phase: "interplanetary_movement", label: "Interplanetary Movement" },
  ];
  if (allowStationaryOrbitalInterception) {
    entries.push({ phase: "stationary_interception", label: "Stationary Interception" });
  }
  entries.push({ phase: "space_combat", label: "Space Combat" });
  if (turnSlot === 1 && hqMode === "relocatable_extension") {
    entries.push({ phase: "hq_transit_init", label: "HQ Transit Init" });
  }
  entries.push(
    { phase: "character_movement", label: "Character Movement" },
    { phase: "surface_movement_and_landings", label: "Surface Movement & Landings" },
    { phase: "enemy_reaction", label: "Enemy Reaction" },
    { phase: "environ_military_combat", label: "Environ Military Combat" },
    { phase: "orbit_reorganization", label: "Orbit Reorganization" },
    { phase: "opposing_search", label: "Opposing Search" },
    { phase: "active_missions", label: "Active Missions" },
    { phase: "end_of_player_turn", label: "End of Player Turn" },
  );
  return Object.freeze(entries);
}

export function createInitialProvinceClock(): ProvinceClock {
  return Object.freeze({
    gameTurn: 1,
    strategicStage: "setup",
    playerTurnOrdinal: 0,
    turnSlot: 1,
    activeRole: "hegemony",
    phase: "setup_purchase_deploy",
    segment: "setup",
    interruptStack: Object.freeze([]),
  });
}

export function roleForTurnSlot(slot: ProvinceTurnSlot): Role {
  return slot === 1 ? "insurgent" : "hegemony";
}

/**
 * Computes the next Province FSM clock state according to RULES_SPEC_T2 §1.1 & §1.2.
 * Ensures:
 * - Stationary interception window is strictly BEFORE Space Combat (when enabled).
 * - `hq_transit_init` is strictly at start of Insurgent Character Movement when `hqMode === "relocatable_extension"`.
 * - `playerTurnOrdinal` increments monotonically (1, 2, 3, ...) across all Game Turns.
 * - End of Hegemony Player Turn runs strict sub-steps:
 *   `control_checkpoint_recheck -> control_checkpoint_cleanup -> control_checkpoint_victory -> control_checkpoint_cooldown`.
 */
export function advanceProvinceClock(
  clock: ProvinceClock,
  options: {
    readonly hqMode: HqMode;
    readonly allowStationaryOrbitalInterception: boolean;
  },
): ProvinceClock {
  const { hqMode, allowStationaryOrbitalInterception } = options;

  switch (clock.phase) {
    // --- Setup Sequence (§1.1) ---
    case "setup_purchase_deploy":
      if (clock.activeRole === "hegemony") return Object.freeze({ ...clock, activeRole: "insurgent" });
      return Object.freeze({ ...clock, phase: "setup_characters_possessions", segment: "setup" });
    case "setup_characters_possessions":
      if (hqMode !== "disabled") {
        return Object.freeze({
          ...clock,
          activeRole: "insurgent",
          phase: "setup_hq_select",
          segment: "setup",
        });
      }
      // With HQ disabled, proceed directly to the first reinforcement window.
    case "setup_hq_select":
      return Object.freeze({
        ...clock,
        gameTurn: 1,
        strategicStage: "reinforcements",
        playerTurnOrdinal: 1,
        turnSlot: 1,
        activeRole: "insurgent",
        phase: "reinforcements_and_fp",
        segment: "reinforcements",
      });

    // --- Per-Game-Turn Sequence (§1.2) ---
    case "reinforcements_and_fp":
      return Object.freeze({
        ...clock,
        strategicStage: "player_turn",
        phase: "active_healing",
        segment: clock.turnSlot === 1 ? "insurgent_turn" : "hegemony_turn",
      });

    case "active_healing":
      return Object.freeze({ ...clock, phase: "interplanetary_movement" });

    case "interplanetary_movement":
      return Object.freeze({
        ...clock,
        phase: allowStationaryOrbitalInterception ? "stationary_interception" : "space_combat",
      });

    case "stationary_interception":
      return Object.freeze({ ...clock, phase: "space_combat" });

    case "space_combat":
      if (clock.turnSlot === 1 && hqMode === "relocatable_extension") {
        return Object.freeze({ ...clock, phase: "hq_transit_init" });
      }
      return Object.freeze({ ...clock, phase: "character_movement" });

    case "hq_transit_init":
      return Object.freeze({ ...clock, phase: "character_movement" });

    case "character_movement":
      return Object.freeze({ ...clock, phase: "surface_movement_and_landings" });

    case "surface_movement_and_landings":
      return Object.freeze({ ...clock, phase: "enemy_reaction" });

    case "enemy_reaction":
      return Object.freeze({ ...clock, phase: "environ_military_combat" });

    case "environ_military_combat":
      return Object.freeze({ ...clock, phase: "orbit_reorganization" });

    case "orbit_reorganization":
      return Object.freeze({ ...clock, phase: "opposing_search" });

    case "opposing_search":
      return Object.freeze({ ...clock, phase: "active_missions" });

    case "active_missions":
      return Object.freeze({ ...clock, phase: "end_of_player_turn" });

    case "end_of_player_turn":
      if (clock.turnSlot === 1) {
        // Transition to Hegemony Player Turn (turnSlot 2, playerTurnOrdinal + 1)
        return Object.freeze({
          ...clock,
          strategicStage: "reinforcements",
          playerTurnOrdinal: clock.playerTurnOrdinal + 1,
          turnSlot: 2,
          activeRole: "hegemony",
          phase: "reinforcements_and_fp",
          segment: "reinforcements",
        });
      }
      // End of Hegemony Player Turn -> Control Checkpoint (strict sub-step order)
      return Object.freeze({
        ...clock,
        strategicStage: "control_checkpoint",
        phase: "control_checkpoint_recheck",
        segment: "control_checkpoint",
      });

    case "control_checkpoint_recheck":
      return Object.freeze({ ...clock, phase: "control_checkpoint_cleanup" });

    case "control_checkpoint_cleanup":
      return Object.freeze({ ...clock, phase: "control_checkpoint_victory" });

    case "control_checkpoint_victory":
      return Object.freeze({ ...clock, phase: "control_checkpoint_cooldown" });

    case "control_checkpoint_cooldown":
      return Object.freeze({
        ...clock,
        gameTurn: clock.gameTurn + 1,
        playerTurnOrdinal: clock.playerTurnOrdinal + 1,
        strategicStage: "reinforcements",
        turnSlot: 1,
        activeRole: "insurgent",
        phase: "reinforcements_and_fp",
        segment: "reinforcements",
      });

    case "game_over":
      return clock;
  }
}

/**
 * Executes End-of-Insurgent-Player-Turn cleanup:
 * - Decrements HQ cooldown by 1 (floored at 0) when `hqMode === "relocatable_extension"`.
 * - Resets per-phase orbital rescue usage flags.
 */
export function resolveEndOfInsurgentPlayerTurn(state: ProvinceState): ProvinceState {
  if (state.clock.turnSlot !== 1) return state;
  const nextHq = decrementHqCooldown(state.hq);
  const nextPlanets = Object.fromEntries(
    Object.entries(state.planets).map(([pid, planet]) => [
      pid,
      planet.orbitalRescueUsedThisPhase
        ? Object.freeze({ ...planet, orbitalRescueUsedThisPhase: false })
        : planet,
    ]),
  );
  return Object.freeze({
    ...state,
    hq: nextHq,
    planets: Object.freeze(nextPlanets),
  });
}

/**
 * Executes End-of-Hegemony-Player-Turn Control Checkpoint in STRICT normative order:
 *   (1) HQ destination recheck & completion
 *   (2) Planet control conversions & unspent FP expiry (no Galactic upkeep in Tier 2)
 *   (3) Victory evaluation
 *   (4) Cooldown decrement by 1
 */
export function resolveEndOfHegemonyCheckpoint(
  state: ProvinceState,
  params: {
    readonly hqCheckpoint: Omit<HqCheckpointInput, "currentTurn" | "currentPlayerTurnOrdinal" | "evaluateVictory">;
    readonly runControlConversions?: (s: ProvinceState) => ProvinceState;
    readonly evaluateVictory?: (s: ProvinceState) => unknown;
  },
): {
  readonly state: ProvinceState;
  readonly hqResult: HqCheckpointResult;
  readonly victoryResult: unknown;
  readonly expiredForcePoints: Readonly<Record<Role, number>>;
} {
  const expiredForcePoints: Readonly<Record<Role, number>> = {
    insurgent: getAuthoritativeForcePoints(state, "insurgent"),
    hegemony: getAuthoritativeForcePoints(state, "hegemony"),
  };
  let workingAfterCleanup: ProvinceState = state;
  let capturedVictoryResult: unknown = null;

  const hqResult = resolveEndOfHegemonyTurnCheckpoint(state.hq, {
    ...params.hqCheckpoint,
    currentTurn: state.clock.gameTurn,
    currentPlayerTurnOrdinal: state.clock.playerTurnOrdinal,
    evaluateVictory: (hqAfterRecheck: HqState) => {
      // Step 2: Planet control conversions & unspent-FP expiry (incl. private HQ FP balance) strictly before victory eval
      const hqAfterExpiry =
        hqAfterRecheck.tier === "province"
          ? Object.freeze({ ...hqAfterRecheck, insurgentPrivateBalance: 0 })
          : hqAfterRecheck;
      let s: ProvinceState = Object.freeze({
        ...state,
        hq: hqAfterExpiry,
        economy: Object.freeze({
          ...state.economy,
          pdbUpgradesThisTurn: {},
          forcePointsByRole: Object.freeze({ insurgent: 0, hegemony: 0 }),
        }),
      });
      if (params.runControlConversions !== undefined) {
        s = params.runControlConversions(s);
      }
      workingAfterCleanup = s;
      // Step 3: Victory evaluation
      capturedVictoryResult = params.evaluateVictory ? params.evaluateVictory(s) : null;
      return capturedVictoryResult;
    },
  });

  // Step 4: Apply post-decrement HQ state (re-enforcing expired private FP on Province tier) and reset per-phase flags
  const finalHq =
    hqResult.state.tier === "province"
      ? Object.freeze({ ...hqResult.state, insurgentPrivateBalance: 0 })
      : hqResult.state;
  const nextPlanets = Object.fromEntries(
    Object.entries(workingAfterCleanup.planets).map(([pid, planet]) => [
      pid,
      planet.orbitalRescueUsedThisPhase
        ? Object.freeze({ ...planet, orbitalRescueUsedThisPhase: false })
        : planet,
    ]),
  );

  const finalState: ProvinceState = Object.freeze({
    ...workingAfterCleanup,
    hq: finalHq,
    planets: Object.freeze(nextPlanets),
  });

  return Object.freeze({
    state: finalState,
    hqResult: { ...hqResult, state: finalHq },
    victoryResult: capturedVictoryResult,
    expiredForcePoints: Object.freeze(expiredForcePoints),
  });
}

/** Advance a full snapshot so leftover deployment points never enter turn one. */
export function advanceProvincePhase(state: ProvinceState): ProvinceState {
  const clock = advanceProvinceClock(state.clock, state);
  if (state.clock.strategicStage !== "setup" || clock.strategicStage === "setup") return { ...state, clock };
  return {
    ...state, clock, hq: { ...state.hq, insurgentPrivateBalance: 0 },
    economy: { ...state.economy, forcePointsByRole: { insurgent: 0, hegemony: 0 } },
  };
}
