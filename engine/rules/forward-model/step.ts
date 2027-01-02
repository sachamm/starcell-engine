import { resolveCharacterDef, resolveCharacterDefById } from "../../core/character-resolve.js";
import { createHqFact, createTransportSighting, resolveHqSweepResult } from "../queries/hq-facts.js";
import { buildOrbitalDetectionProfile, resolveOrbitalDetectionRoll } from "../queries/orbital-detection.js";
import { differentialToOperativeColumnIndex, OPERATIVE_CRT_COLUMNS, lookupBreakOffThresholds, lookupOperativeCrtCell } from "../tables/operative-crt.js";
import { findShortestSpaceRoute, previewRepairCheck, provinceLossMultiplier } from "../queries/province-queries.js";
import { computeMilitaryHyperjumpProfile, resolveHyperjumpRoll } from "../queries/tables/hyperjump.js";
import { clampMilitaryColumnBigInt, computeUnshiftedMilitaryColumnIndexBigInt } from "../queries/tables/military-crt.js";
import { lookupPdbSpaceProfile, resolvePdbSpaceDamage } from "../queries/tables/pdb-space.js";
import { evaluateObservedCondition } from "../../core/observed-conditions.js";
import type { PossessionMode } from "../../core/campaign.js";
import { computeTransportEvasion } from "../queries/tables/detection.js";
import { evaluateDominoCascade, type DominoQuotaSource, type DominoTriggerFamily } from "../queries/province-queries.js";
import { oppositeRole } from "../../core/loyalty.js";
import { resolveEffectiveUnitTemplate, templateSupportsEnvironType } from "../../core/unit-resolve.js";
import type { EnvironType } from "../../core/ids.js";
import type { PublicRules, RulesProvinceState } from "./types.js";
import { orderedOperatives, cleanupProvinceMission, resolveEffectiveMissionMinLetters, resumeProvinceUnitTargets, setInoperative, stripPossession } from "./mission-event.js";
import { computeEnvironStackingUsage } from "../queries/stacking.js";
import { resolveProvincePossessionDurability } from "../queries/possessions.js";
import { canPurchaseProvinceTemplateCount } from "../queries/economy.js";
import { getHqCooldownConfig, getHqRelocationCost } from "../queries/hq-config.js";
import { getEffectiveOperativeStat } from "../../core/operative-stats.js";
import { allowsSameCardRebellion } from "../policies/index.js";
import { detectionBaseDelta } from "../../core/catalog.js";
/**
 * Phase 3.0 Generic Forward Model Stepper (`step<S extends RulesState>`).
 *
 * - Generic over `<S extends RulesState>` so `SimState` branding is preserved across
 *   arbitrary multi-step rollouts (`step(simState, action, chance).state` has type `SimState`).
 * - Copy-on-write structural sharing: touches ONLY modified entities/maps (zero `deepCloneJson`)
 *   so median `step()` runs well under `30 µs` (Tiers 1–2) and `75 µs` (Tier 3).
 * - Preserves the exact Tier 3 Galactic 4-player-turn cycle (`turnSlot: 1 -> 2 -> 3 -> 4 -> nextTurn slot 1`)
 *   with monotonic `playerTurnOrdinal` and mid-turn / end-of-turn checkpoints.
 * - Uses the Province victory AST and preserves legacy scoring for other tiers.
 * - Resolves all randomness strictly through `ChanceSource` (supporting both `RngChanceSource`
 *   and `EnumeratingChanceSource`).
 */


import { applyMissionEffects, expireStatModifiers, removeMissionFatalities, removePlanetCamps, resolveCardEvent } from "./mission-event.js";
import { stepOperativeCombat } from "./operative-combat.js";
import type { ActionPayload } from "../../core/actions.js";
import type { Effect, InstantVictoryPredicate } from "../../core/campaign.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../core/config.js";
import { evaluateBonusDrawFormula, isLoyaltyLocked, shiftLoyaltyValue } from "../queries/tables.js";
import type { EnvironId, LoyaltyLevel, PdbLevel, PlanetId, Role, UnitId } from "../../core/ids.js";
import type { ObservedHqImmutableFactV2 } from "../../core/observation.js";
import { canRepairBase, normalizePlanetControlState, recomputePlanetsControl } from "./control.js";
import {
  computePlanetTaxation,
  scoreGalacticDeadline,
  classifyGalacticEndgameLadder,
  type GalacticVictoryPlanetInput,
  DEFAULT_GALACTIC_PLANET_CLASS_WEIGHTS,
  DEFAULT_GALACTIC_TERRITORIAL_VP_THRESHOLD,
  HEGEMONY_DEFAULT_RESOURCE_CAP,
  type TaxRateChoice,
} from "../queries/galactic-queries.js";
import {
  buildDetectionProfile,
  resolveDetectionRoll,
} from "../tables/detection.js";
import {
  buildMilitaryCombatProfile,
  lookupMilitaryCrtCell,
  resolveDefenseFireRoll,
} from "../tables/military-crt.js";
import { lookupSearchCell, resolveSearchCheck } from "../tables/search.js";
import { makeBernoulliNode, makeDieRollNode } from "./chance.js";
import type {
  ChanceSource,
  ForwardModelEvent,
  ForwardStepResult,
  ObservedTerminalOutcome,
  RulesEnvironState,
  RulesGalacticState,
  RulesState,
  RulesUnitState,
} from "./types.js";

function computeMaxFeasibleLossRemoval(strengths: readonly number[], ceiling: number): number {
  if (ceiling <= 0 || !strengths.length) return 0;
  const reachable = new Uint8Array(ceiling + 1);
  reachable[0] = 1;
  for (const strength of strengths) {
    if (strength <= 0) continue;
    for (let n = ceiling; n >= strength; n--) if (reachable[n - strength]) reachable[n] = 1;
    if (reachable[ceiling]) return ceiling;
  }
  while (ceiling > 0 && !reachable[ceiling]) ceiling--;
  return ceiling;
}

const T1_PHASE_ORDER = [
  "turn_start_heal",
  "movement",
  "reaction",
  "military_combat",
  "search",
  "mission",
  "turn_end_heal",
  "interphase",
] as const;

const T3_PT1_PHASES = [
  "galactic_event",
  "resource_administration",
  "strategic_assignment",
  "active_healing",
  "interplanetary_movement",
  "stationary_interception",
  "space_combat",
  "hq_transit_init",
  "character_movement",
  "surface_movement_and_landings",
  "enemy_reaction",
  "environ_military_combat",
  "orbit_reorganization",
  "opposing_search",
  "active_missions",
  "end_of_player_turn",
] as const;

const T3_PT2_PHASES = [
  "active_healing",
  "interplanetary_movement",
  "stationary_interception",
  "space_combat",
  "character_movement",
  "surface_movement_and_landings",
  "enemy_reaction",
  "environ_military_combat",
  "orbit_reorganization",
  "opposing_search",
  "active_missions",
  "end_of_player_turn",
  "mid_turn_checkpoint",
] as const;

const T3_PT3_PHASES = [
  "active_healing",
  "interplanetary_movement",
  "stationary_interception",
  "space_combat",
  "hq_transit_init",
  "character_movement",
  "surface_movement_and_landings",
  "enemy_reaction",
  "environ_military_combat",
  "orbit_reorganization",
  "opposing_search",
  "active_missions",
  "end_of_player_turn",
] as const;

const T3_PT4_PHASES = [
  "active_healing",
  "interplanetary_movement",
  "stationary_interception",
  "space_combat",
  "character_movement",
  "surface_movement_and_landings",
  "enemy_reaction",
  "environ_military_combat",
  "orbit_reorganization",
  "opposing_search",
  "active_missions",
  "end_of_player_turn",
  "end_of_turn_checkpoint",
] as const;

function appendHqConfirmedFactFrom(
  facts: readonly ObservedHqImmutableFactV2[],
  state: RulesState,
  environId: EnvironId,
  planetId: PlanetId | null,
): readonly ObservedHqImmutableFactV2[] {
  const nextIdx = facts.length + 1;
  const fact: ObservedHqImmutableFactV2 = {
    id: `fact_hq_confirmed_${state.turn}_${state.obsSeq}_${nextIdx}`,
    kind: "hq_confirmed",
    turn: state.turn,
    playerTurnOrdinal: state.galactic?.playerTurnOrdinal ?? state.turn,
    ...(planetId !== null ? { planetId } : {}),
    environId,
    text: `HQ confirmed at ${environId}, T${state.turn}`,
  };
  return [...facts, fact];
}

function appendHqConfirmedFact(
  state: RulesState,
  environId: EnvironId,
  planetId: PlanetId | null,
): readonly ObservedHqImmutableFactV2[] {
  return appendHqConfirmedFactFrom(state.hq.immutableFacts, state, environId, planetId);
}

function appendHqTransportFact(
  facts: readonly ObservedHqImmutableFactV2[],
  state: RulesState,
  kind: "detected_transport_departure" | "detected_transport_arrival",
  planetId: PlanetId | null,
): readonly ObservedHqImmutableFactV2[] {
  const nextIdx = facts.length + 1;
  const fact: ObservedHqImmutableFactV2 = {
    id: `fact_${kind}_${state.turn}_${state.obsSeq}_${nextIdx}`,
    kind,
    turn: state.turn,
    playerTurnOrdinal: state.galactic?.playerTurnOrdinal ?? state.turn,
    ...(planetId !== null ? { planetId } : {}),
    text:
      kind === "detected_transport_departure"
        ? `Transport departure detected${planetId !== null ? ` at ${planetId}` : ""}, T${state.turn}`
        : `Transport arrival detected${planetId !== null ? ` at ${planetId}` : ""}, T${state.turn}`,
  };
  return [...facts, fact];
}

/** Deduplicate passengers during transfers and include losses absent from the live roster. */
function provinceRoster(state: RulesState) {
  const groups = [...Object.values(state.environs), ...Object.values(state.province?.orbits ?? {}),
    ...(state.province?.driftStacks ?? [])];
  const ops = new Map(groups.flatMap(g => g.operatives.map(o => [o.id, o] as const)));
  for (const op of state.transit?.passengers ?? []) ops.set(op.id, op);
  const captured = { insurgent: 0, hegemony: 0 };
  const killed = { insurgent: 0, hegemony: 0 };
  const living = { insurgent: 0, hegemony: 0 };
  for (const op of ops.values()) {
    if (op.lane === "prisoner") captured[op.role]++;
    else if (op.lane === "eliminated") killed[op.role]++;
    else if (op.lane !== "reserve") living[op.role]++;
  }
  for (const role of ["insurgent", "hegemony"] as const) {
    killed[role] = Math.max(killed[role], state.eliminatedOperativesByRole?.[role] ?? 0) +
      (state.province?.retiredSubstituteCountByRole?.[role] ?? 0);
  }
  return { captured, killed, living };
}

function containsHq(p: InstantVictoryPredicate): boolean {
  return p.kind === "hq_revealed" || ((p.kind === "all_of" || p.kind === "any_of") && p.predicates.some(containsHq));
}

function provinceVictory(state: RulesState, window: "immediate" | "checkpoint" | "deadline"): ObservedTerminalOutcome | null {
  const ast = state.victoryConditionAst;
  if (!ast) return null;
  const planets = Object.values(state.planets);
  const running = ast.runningTerritorialSchedule;
  const end = ast.endOfGameScoring;
  function territory(worlds: typeof planets, role: Role, weights?: typeof state.galacticPlanetClassWeights) {
    return worlds.reduce((sum, p) => p.actualController !== role ? sum : sum + BigInt(!weights ? 1 :
      p.isCentralGovernmentSeat ? weights.centralSeat : p.isFirstProvinceCapital ? weights.firstProvinceCapital :
      p.isProvincialCapital ? weights.otherCapital : p.isStarFaringHomeworld ? weights.starFaringHomeworld :
      weights.standardPlanet), 0n);
  }
  let winner: Role | undefined;
  let winningPredicateId: string | undefined;
  for (const id of ast.terminalPrecedence) {
    const pred = ast.instantPredicates.find(p => p.id === id);
    if (pred && (window !== "immediate" || (pred.evaluationWindow === "immediate" && !containsHq(pred.condition))) &&
        (window !== "checkpoint" || state.phase === "control_checkpoint_victory" || pred.evaluationWindow !== "end_of_game_turn") &&
        evaluateForwardInstantPredicate(state, pred.condition)) winner = pred.winner;
    else if (window === "immediate") continue;
    else if (running?.id === id && territory(planets, running.role, running.weights) >= BigInt(running.threshold))
      winner = running.role;
    else if (end?.id !== id || state.turn < end.turnDeadline) continue;
    winningPredicateId = id;
    break;
  }
  if (!winner && !winningPredicateId && window !== "deadline") return null;
  const scores = { insurgent: 0n, hegemony: 0n };
  const parts = { worlds: 0n, losses: 0n, captives: 0n, intelligence: 0n };
  const { captured, killed } = provinceRoster(state);
  for (const e of end?.schedules ?? []) {
    const { subject, scoringRole } = e;
    const worlds = subject.kind === "named_planet_ids" ? planets.filter(p => subject.planetIds.includes(p.id)) : planets;
    const role = "role" in subject ? subject.role : oppositeRole(scoringRole);
    let n: bigint;
    let part: keyof typeof parts = "worlds";
    switch (e.metric) {
      case "controlled_planets_weighted": n = territory(worlds, scoringRole, e.planetClassWeights ?? running?.weights); break;
      case "named_planet_subset_controlled": n = territory(worlds, scoringRole); break;
      case "planets_in_control_state": n = BigInt(worlds.filter(p => e.controlStates?.some(c => c === p.controlState)).length); break;
      case "planets_at_loyalty": n = BigInt(worlds.filter(p => p.loyalty === e.loyalty &&
        !e.excludeControlStates?.some(c => c === p.controlState)).length); break;
      case "rebellions_active": n = BigInt(worlds.filter(p => p.controlState === "rebellion").length); break;
      case "political_loyalty_delta": n = worlds.reduce((sum, p) => p.loyalty === null ? sum :
        sum + BigInt(p.loyalty - (state.initialLoyaltyByPlanet?.[p.id] ?? p.loyalty)) * (scoringRole === "insurgent" ? -1n : 1n), 0n); break;
      case "operatives_captured": n = BigInt(captured[role]); part = "captives"; break;
      case "operatives_eliminated": n = BigInt(killed[role]); part = "losses"; break;
      case "intel_mission_vp_capped": n = BigInt(state.intelObjective["role" in subject ? subject.role : scoringRole]); part = "intelligence"; break;
      case "hq_revealed_status":
        if (state.hq.mode === "relocatable_extension") throw new RangeError("Relocatable HQ cannot score disclosure");
        n = BigInt(state.hq.mode !== "disabled" && state.hq.hqRevealed); break;
    }
    let delta = n * BigInt(e.weight);
    if (e.cap !== undefined) {
      const cap = BigInt(e.cap);
      delta = delta > cap ? cap : delta < -cap ? -cap : delta;
    }
    scores[scoringRole] += delta;
    if (scoringRole === "insurgent") parts[part] += delta;
  }
  const threshold = end?.deadlineScoreThreshold;
  winner ??= threshold ? (scores[threshold.role] >= BigInt(threshold.minScore) ? threshold.role : oppositeRole(threshold.role))
    : scores.insurgent === scores.hegemony ? end?.tieBreaker ?? "hegemony"
    : scores.insurgent > scores.hegemony ? "insurgent" : "hegemony";
  winningPredicateId ??= end?.id;
  const clock = state.province?.clock;
  return { winner, ...(winningPredicateId && { winningPredicateId }),
    reason: winningPredicateId === end?.id ? "turn_limit_vp" : "instant_victory",
    finalVp: { insurgent: Number(scores.insurgent), hegemony: Number(scores.hegemony) },
    ...(clock && { endedAtPhase: clock.phase, endedAtTurnSlot: clock.turnSlot,
      endedAtTurn: state.turn, endedAtActiveTurnRole: clock.activeRole }),
    terminalCapturedCountsByRole: captured, terminalScoreContributions: { worlds: Number(parts.worlds),
      intelligence: Number(parts.intelligence), losses: Number(parts.losses), captives: Number(parts.captives) } };
}

const activeMilitary = new Set(["on_map", "in_orbit", "in_drift", "loaded_cargo", "in_transit", "withheld", "off_map_reserve"]);

export function evaluateForwardModelVictory(
  state: RulesState,
  reason: "turn_limit_vp" | "instant_victory" = "turn_limit_vp",
): ObservedTerminalOutcome {
  if (state.tier === "province") return provinceVictory(state, "deadline") ??
    { winner: null, reason, finalVp: { insurgent: 0, hegemony: 0 } };
  // Tier 3 Galactic uses Galactic territorial VP (5/5/4/3/1) against threshold 26 (5068650978).
  if (state.tier === "galactic") {
    const ast = state.victoryConditionAst;
    const running = ast?.runningTerritorialSchedule;
    const weights = running?.weights ?? state.galacticPlanetClassWeights ?? DEFAULT_GALACTIC_PLANET_CLASS_WEIGHTS;
    const graduated = state.variantFlags.graduatedEndgameWithoutInstantVictory;
    const scoringRole = graduated ? "insurgent" : running?.role ?? "insurgent";
    const threshold = running?.threshold ?? state.galacticVpThreshold ?? DEFAULT_GALACTIC_TERRITORIAL_VP_THRESHOLD;
    const deadline = ast?.endOfGameScoring;
    if (!graduated && reason === "turn_limit_vp" && deadline && state.turn >= deadline.turnDeadline) {
      const planets = Object.values(state.planets).map((p): GalacticVictoryPlanetInput => ({
        planetId: p.id, isDestroyed: p.controlState === "destroyed",
        controlState: p.controlState as GalacticVictoryPlanetInput["controlState"],
        actualController: p.actualController as GalacticVictoryPlanetInput["actualController"],
        loyalty: (p.loyalty ?? 0) as LoyaltyLevel,
        initialLoyalty: (state.initialLoyaltyByPlanet?.[p.id] ?? 0) as LoyaltyLevel,
        isCentralGovernmentSeat: !!p.isCentralGovernmentSeat, isFirstProvinceCapital: !!p.isFirstProvinceCapital,
        isProvincialCapital: !!p.isProvincialCapital, isStarFaringHomeworld: !!p.isStarFaringHomeworld,
      }));
      const operatives = Object.values(state.environs).flatMap(e => e.operatives);
      const { winner, scoresByRole } = scoreGalacticDeadline({ planets, operatives,
        ...(state.eliminatedOperativesByRole && { eliminatedOperativesByRole: state.eliminatedOperativesByRole }),
        intelMissionVpByRole: { insurgent: Number(state.intelObjective.insurgent), hegemony: Number(state.intelObjective.hegemony) },
      }, deadline, state.hq.hqRevealed, weights);
      return { winner, reason, finalVp: scoresByRole };
    }
    let territorialVp = 0;

    for (const planetId of state.planetOrder) {
      const planet = state.planets[planetId];
      if (planet === undefined || planet.controlState === "destroyed") continue;
      if (planet.actualController !== scoringRole) continue;

      if (planet.isCentralGovernmentSeat) {
        territorialVp += weights.centralSeat;
      } else if (planet.isFirstProvinceCapital) {
        territorialVp += weights.firstProvinceCapital;
      } else if (planet.isProvincialCapital) {
        territorialVp += weights.otherCapital;
      } else if (planet.isStarFaringHomeworld) {
        territorialVp += weights.starFaringHomeworld;
      } else {
        territorialVp += weights.standardPlanet;
      }
    }

    if (graduated && reason === "turn_limit_vp") {
      const ladder = classifyGalacticEndgameLadder(territorialVp);
      return { winner: ladder.winner === "none" ? null : ladder.winner, reason: "graduated_endgame_ladder",
        finalVp: { insurgent: territorialVp, hegemony: 0 } };
    }
    const opponent = scoringRole === "insurgent" ? "hegemony" : "insurgent";
    const winner: Role = territorialVp >= threshold ? scoringRole : opponent;
    const oppositeVp = territorialVp === 0 ? 0 : -territorialVp;
    return {
      winner,
      reason,
      finalVp: {
        insurgent: scoringRole === "insurgent" ? territorialVp : oppositeVp,
        hegemony: scoringRole === "hegemony" ? territorialVp : oppositeVp,
      },
    };
  }

  const schedule = state.victorySchedule;
  let insurgentVp = 0;

  for (const planetId of state.planetOrder) {
    const planet = state.planets[planetId];
    if (planet === undefined) continue;
    if (planet.controlState === "insurgent_controlled" || planet.controlState === "insurgent_state") {
      insurgentVp += schedule.insurgentControlledPlanet;
    } else if (planet.controlState === "rebellion" || planet.controlState === "in_rebellion") {
      insurgentVp += schedule.rebellionPlanet;
    } else if (planet.loyalty === -2) {
      insurgentVp += schedule.unrestNonRebellionPlanet;
    } else if (planet.loyalty === 2) {
      insurgentVp += schedule.patrioticPlanet;
    }
  }

  const seenOperatives = new Set<string>();
  const inEnvEliminated: Record<Role, number> = { insurgent: 0, hegemony: 0 };
  for (const env of Object.values(state.environs)) {
    for (const op of env.operatives) {
      if (seenOperatives.has(op.id)) continue;
      seenOperatives.add(op.id);
      if (op.lane === "eliminated") {
        inEnvEliminated[op.role] += 1;
      } else if (op.lane === "prisoner") {
        insurgentVp +=
          op.role === "hegemony"
            ? schedule.capturedEnemyOperative
            : schedule.capturedFriendlyOperative;
      }
    }
  }

  const totalEliminatedHeg = Math.max(
    inEnvEliminated.hegemony,
    state.eliminatedOperativesByRole?.hegemony ?? 0,
  );
  const totalEliminatedIns = Math.max(
    inEnvEliminated.insurgent,
    state.eliminatedOperativesByRole?.insurgent ?? 0,
  );
  insurgentVp += totalEliminatedHeg * schedule.killedEnemyOperative;
  insurgentVp += totalEliminatedIns * schedule.killedFriendlyOperative;

  if (state.intelObjective.insurgent) {
    insurgentVp += schedule.insurgentIntelObjective;
  }
  if (state.intelObjective.hegemony) {
    insurgentVp += schedule.hegemonyIntelObjective;
  }

  const winner: Role = insurgentVp >= schedule.vpThreshold ? "insurgent" : "hegemony";
  return {
    winner,
    reason,
    finalVp: {
      insurgent: insurgentVp,
      hegemony: insurgentVp === 0 ? 0 : -insurgentVp,
    },
  };
}

function evaluateForwardInstantPredicate(
  state: RulesState,
  predicate: InstantVictoryPredicate,
): boolean {
  const controlledBy = (role: Role): string[] =>
    state.planetOrder.filter((pid) => state.planets[pid]?.actualController === role);

  switch (predicate.kind) {
    case "all_of":
      return predicate.predicates.every((p) => evaluateForwardInstantPredicate(state, p));
    case "any_of":
      return predicate.predicates.some((p) => evaluateForwardInstantPredicate(state, p));
    case "any_planet_controlled":
      return controlledBy(predicate.role).length > 0;
    case "all_planets_controlled":
      return (
        state.planetOrder.length > 0 &&
        controlledBy(predicate.role).length === state.planetOrder.length
      );
    case "specific_planet_plus_others_controlled": {
      const ctrl = controlledBy(predicate.role);
      return ctrl.includes(predicate.planetId) && ctrl.length - 1 >= predicate.otherCount;
    }
    case "min_operatives_neutralized": {
      if (state.tier === "province") {
        const { captured, killed, living } = provinceRoster(state);
        const lost = captured[predicate.targetRole] + killed[predicate.targetRole];
        return predicate.count === "all" ? lost > 0 && !living[predicate.targetRole] : lost >= predicate.count;
      }
      const seen = new Set<string>();
      let activeCount = 0;
      let neutralized = state.eliminatedOperativesByRole?.[predicate.targetRole] ?? 0;
      const groups = Object.values(state.environs).map(env => env.operatives);

      for (const group of groups) {
        for (const op of group) {
          if (op.role !== predicate.targetRole || op.lane === "reserve" || seen.has(op.id)) continue;
          seen.add(op.id);
          if (op.lane === "prisoner") {
            neutralized += 1;
          } else if (op.lane !== "eliminated") {
            activeCount += 1;
          }
        }
      }
      if (predicate.count === "all") {
        return neutralized > 0 && activeCount === 0;
      }
      return neutralized >= predicate.count;
    }
    case "multi_named_planets_plus_others_controlled": {
      if (state.tier !== "province") return false;
      const ids = controlledBy(predicate.role);
      return predicate.planetIds.length > 0 && new Set(predicate.planetIds).size === predicate.planetIds.length &&
        predicate.planetIds.every(id => ids.includes(id)) &&
        ids.filter(id => !predicate.planetIds.includes(id)).length >= predicate.otherCount;
    }
    case "active_military_unit_count": {
      if (state.tier !== "province") return false;
      const units = new Map(Object.values(state.units).map(unit => [unit.id, unit]));
      for (const unit of state.withheldRebels ?? []) units.set(unit.id, unit);
      for (const unit of state.transit?.units ?? []) units.set(unit.id, unit);
      const count = [...units.values()].filter(u => u.role === predicate.role &&
        activeMilitary.has(u.status ?? "on_map") && (predicate.includeSpecialists !== false ||
          (u.unitClass ?? state.unitTemplates?.find(t => t.id === u.templateId)?.unitClass) !== "specialist_ambush")).length;
      return predicate.op === "eq" ? count === predicate.count :
        predicate.op === "gte" ? count >= predicate.count : count <= predicate.count;
    }
    case "hq_revealed":
      return state.hq.mode !== "disabled" && state.hq.hqRevealed;
    case "controlled_planet_count": {
      const count = controlledBy(predicate.role).length;
      if (predicate.op === "eq") return count === predicate.count;
      if (predicate.op === "gte") return count >= predicate.count;
      return count <= predicate.count;
    }
  }
}

/**
 * Evaluates Instant Victory predicates at checkpoints (matching `evaluateInstantVictory()`
 * in `engine/rules/victory.ts` and Galactic immediate/checkpoint victory rules).
 */
export function evaluateForwardModelInstantVictory(
  state: RulesState,
  timing: "active_turn" | "interphase",
): ObservedTerminalOutcome | null {
  if (state.tier === "province") return provinceVictory(state, timing === "active_turn" ? "immediate" : "checkpoint");
  const suppressInstant = state.tier === "galactic" && state.variantFlags.graduatedEndgameWithoutInstantVictory;
  if (!suppressInstant && state.instantVictory !== undefined) {
    const insWin =
      state.instantVictory.insurgent !== undefined &&
      evaluateForwardInstantPredicate(state, state.instantVictory.insurgent);
    const hegWin =
      state.instantVictory.hegemony !== undefined &&
      evaluateForwardInstantPredicate(state, state.instantVictory.hegemony);

    if (insWin || hegWin) {
      const base = evaluateForwardModelVictory(state, "instant_victory");
      let winner: Role;
      if (insWin && !hegWin) {
        winner = "insurgent";
      } else if (hegWin && !insWin) {
        winner = "hegemony";
      } else if (timing === "active_turn") {
        winner = state.activeTurnRole;
      } else {
        winner = base.finalVp.insurgent >= state.victorySchedule.vpThreshold ? "insurgent" : "hegemony";
      }
      return {
        winner,
        reason: "instant_victory",
        finalVp: base.finalVp,
      };
    }
  }

  // Galactic normative checkpoint victory precedence:
  // instant_all_operatives_neutralized > instant_exposed_hq_zero_planets > insurgent_territorial_threshold
  if (state.tier === "galactic") {
    const allOpsNeutralized = !suppressInstant && evaluateForwardInstantPredicate(state, {
      kind: "min_operatives_neutralized",
      targetRole: "insurgent",
      count: "all",
    });
    if (allOpsNeutralized) {
      const base = evaluateForwardModelVictory(state, "instant_victory");
      return {
        winner: "hegemony",
        reason: "instant_all_operatives_neutralized",
        finalVp: base.finalVp,
      };
    }

    const insControlledCount = state.planetOrder.filter(
      (pid) => state.planets[pid]?.actualController === "insurgent",
    ).length;
    if (!suppressInstant && !state.variantFlags.disableExposedHqInstantDefeat && state.hq.mode !== "disabled" &&
        state.hq.hqRevealed && insControlledCount === 0) {
      const base = evaluateForwardModelVictory(state, "instant_victory");
      return {
        winner: "hegemony",
        reason: "instant_exposed_hq_zero_planets",
        finalVp: base.finalVp,
      };
    }

    const ast = state.victoryConditionAst;
    const running = ast?.runningTerritorialSchedule;
    const endOfTurn = state.galactic?.turnSlot === 4;
    if (!suppressInstant && timing === "interphase" && (!ast || running) &&
        (running?.evaluationWindow !== "end_of_game_turn" || endOfTurn)) {
      const role = running?.role ?? "insurgent";
      const threshold = running?.threshold ?? state.galacticVpThreshold ?? DEFAULT_GALACTIC_TERRITORIAL_VP_THRESHOLD;
      const base = evaluateForwardModelVictory(state, "instant_victory");
      if (base.finalVp[role] >= threshold) {
        return {
          winner: role,
          reason: running?.id ?? "insurgent_territorial_threshold",
          finalVp: base.finalVp,
        };
      }
    }
  }

  return null;
}

interface NextPhaseTransition {
  readonly phase: string;
  readonly turn: number;
  readonly activeTurnRole: Role;
  readonly galactic: RulesGalacticState | null;
  readonly runCheckpoint: boolean;
  readonly playerTurnEnded: boolean;
  readonly terminal: boolean;
}

function nextPhaseForTier(state: RulesState): NextPhaseTransition {
  if (state.tier === "galactic") {
    const curGalactic: RulesGalacticState = state.galactic ?? {
      turnSlot: state.activeTurnRole === "insurgent" ? 1 : 2,
      playerTurnOrdinal: Math.max(1, (state.turn - 1) * 4 + (state.activeTurnRole === "insurgent" ? 1 : 2)),
      activeAssignmentCardId: null,
      assignmentQueue: [],
      planetarySecrets: {},
    };
    const slot = curGalactic.turnSlot;
    const slotPhases: readonly string[] =
      slot === 1
        ? T3_PT1_PHASES
        : slot === 2
          ? T3_PT2_PHASES
          : slot === 3
            ? T3_PT3_PHASES
            : T3_PT4_PHASES;

    const idx = slotPhases.indexOf(state.phase);
    if (idx >= 0 && idx < slotPhases.length - 1) {
      const nextPhase = slotPhases[idx + 1]!;
      return {
        phase: nextPhase,
        turn: state.turn,
        activeTurnRole: state.activeTurnRole,
        galactic: curGalactic,
        runCheckpoint: nextPhase === "mid_turn_checkpoint" || nextPhase === "end_of_turn_checkpoint",
        playerTurnEnded: false,
        terminal: false,
      };
    }

    // End of current player-turn slot -> advance slot 1->2->3->4->(nextTurn, slot 1)
    if (slot === 1) {
      return {
        phase: T3_PT2_PHASES[0],
        turn: state.turn,
        activeTurnRole: "hegemony",
        galactic: {
          ...curGalactic,
          turnSlot: 2,
          playerTurnOrdinal: curGalactic.playerTurnOrdinal + 1,
        },
        runCheckpoint: false,
        playerTurnEnded: true,
        terminal: false,
      };
    }
    if (slot === 2) {
      // Mid-turn checkpoint completed -> advance to PT3 (Insurgent) in SAME game turn!
      return {
        phase: T3_PT3_PHASES[0],
        turn: state.turn,
        activeTurnRole: "insurgent",
        galactic: {
          ...curGalactic,
          turnSlot: 3,
          playerTurnOrdinal: curGalactic.playerTurnOrdinal + 1,
        },
        runCheckpoint: state.phase !== "mid_turn_checkpoint",
        playerTurnEnded: true,
        terminal: false,
      };
    }
    if (slot === 3) {
      return {
        phase: T3_PT4_PHASES[0],
        turn: state.turn,
        activeTurnRole: "hegemony",
        galactic: {
          ...curGalactic,
          turnSlot: 4,
          playerTurnOrdinal: curGalactic.playerTurnOrdinal + 1,
        },
        runCheckpoint: false,
        playerTurnEnded: true,
        terminal: false,
      };
    }

    // End of slot 4 (end_of_turn_checkpoint) -> check turn limit or advance Game Turn to slot 1
    const nextTurn = state.turn + 1;
    if (nextTurn > (state.victoryConditionAst?.endOfGameScoring?.turnDeadline ?? state.turnLimit)) {
      return {
        phase: "game_over",
        turn: state.turn,
        activeTurnRole: "hegemony",
        galactic: curGalactic,
        runCheckpoint: state.phase !== "end_of_turn_checkpoint",
        playerTurnEnded: true,
        terminal: true,
      };
    }
    return {
      phase: T3_PT1_PHASES[0],
      turn: nextTurn,
      activeTurnRole: "insurgent",
      galactic: {
        ...curGalactic,
        turnSlot: 1,
        playerTurnOrdinal: curGalactic.playerTurnOrdinal + 1,
      },
      runCheckpoint: state.phase !== "end_of_turn_checkpoint",
      playerTurnEnded: true,
      terminal: false,
    };
  }

  if (state.tier === "province") {
    const normalizedPhase =
      state.phase === "stationary_orbital_interception"
        ? "stationary_interception"
        : state.phase === "missions"
          ? "active_missions"
          : state.phase === "unspent_fp_expiry"
            ? "control_checkpoint_cleanup"
            : state.phase === "cleanup_and_victory"
              ? "control_checkpoint_victory"
              : state.phase;

    switch (normalizedPhase) {
      case "setup_purchase_deploy":
      case "setup_characters_possessions":
      case "setup_hq_select": {
        const phase = normalizedPhase === "setup_purchase_deploy" ?
          state.activeTurnRole === "hegemony" ? "setup_purchase_deploy" : "setup_characters_possessions" :
          normalizedPhase === "setup_characters_possessions" && state.hq.mode !== "disabled" ?
            "setup_hq_select" : "reinforcements_and_fp";
        return { phase, turn: phase === "reinforcements_and_fp" ? 1 : state.turn, activeTurnRole: "insurgent",
          galactic: null, runCheckpoint: false, playerTurnEnded: false, terminal: false };
      }
      case "reinforcements_and_fp":
        return {
          phase: "active_healing",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "active_healing":
        return {
          phase: "interplanetary_movement",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "interplanetary_movement":
        return {
          phase: state.ruleset?.allowStationaryOrbitalInterception === false ? "space_combat" : "stationary_interception",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "stationary_interception":
        return {
          phase: "space_combat",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "space_combat":
        return {
          phase:
            state.activeTurnRole === "insurgent" && state.hq.mode === "relocatable_extension"
              ? "hq_transit_init"
              : "character_movement",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "hq_transit_init":
        return {
          phase: "character_movement",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "character_movement":
        return {
          phase: "surface_movement_and_landings",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "surface_movement_and_landings":
        return {
          phase: "enemy_reaction",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "enemy_reaction":
        return {
          phase: "environ_military_combat",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "environ_military_combat":
        return {
          phase: "orbit_reorganization",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "orbit_reorganization":
        return {
          phase: "opposing_search",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "opposing_search":
        return {
          phase: "active_missions",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "active_missions":
        return {
          phase: "end_of_player_turn",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "end_of_player_turn":
        if (state.activeTurnRole === "insurgent") {
          return {
            phase: "reinforcements_and_fp",
            turn: state.turn,
            activeTurnRole: "hegemony",
            galactic: null,
            runCheckpoint: false,
            playerTurnEnded: true,
            terminal: false,
          };
        }
        return {
          phase: "control_checkpoint_recheck",
          turn: state.turn,
          activeTurnRole: "hegemony",
          galactic: null,
          runCheckpoint: true,
          playerTurnEnded: false,
          terminal: false,
        };
      case "control_checkpoint_recheck":
        return {
          phase: "control_checkpoint_cleanup",
          turn: state.turn,
          activeTurnRole: "hegemony",
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "control_checkpoint_cleanup":
        return {
          phase: "control_checkpoint_victory",
          turn: state.turn,
          activeTurnRole: "hegemony",
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "control_checkpoint_victory":
        return {
          phase: "control_checkpoint_cooldown",
          turn: state.turn,
          activeTurnRole: "hegemony",
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: true,
          terminal: false,
        };
      case "control_checkpoint_cooldown":
      default: {
        const nextTurn = state.turn + 1;
        if (nextTurn > state.turnLimit) {
          return {
            phase: "game_over",
            turn: state.turn,
            activeTurnRole: state.activeTurnRole,
            galactic: null,
            runCheckpoint: false,
            playerTurnEnded: false,
            terminal: true,
          };
        }
        return {
          phase: "reinforcements_and_fp",
          turn: nextTurn,
          activeTurnRole: "insurgent",
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      }
    }
  }

  // Tier 1 (Star System: 2 player turns per Game Turn)
  const order = T1_PHASE_ORDER;
  const normalizedT1Phase = state.phase === "missions" ? "mission" : state.phase;
  const idx = (order as readonly string[]).indexOf(normalizedT1Phase);
  if (idx >= 0 && idx < order.length - 1) {
    const nextPhase = order[idx + 1]!;
    return {
      phase: nextPhase,
      turn: state.turn,
      activeTurnRole: state.activeTurnRole,
      galactic: null,
      runCheckpoint: false,
      playerTurnEnded: false,
      terminal: false,
    };
  }

  if (state.activeTurnRole === "insurgent") {
    return {
      phase: order[0]!,
      turn: state.turn,
      activeTurnRole: "hegemony",
      galactic: null,
      runCheckpoint: false,
      playerTurnEnded: true,
      terminal: false,
    };
  }

  const nextTurn = state.turn + 1;
  if (nextTurn > state.turnLimit) {
    return {
      phase: "game_over",
      turn: state.turn,
      activeTurnRole: state.activeTurnRole,
      galactic: null,
      runCheckpoint: false,
      playerTurnEnded: true,
      terminal: true,
    };
  }

  return {
    phase: order[0]!,
    turn: nextTurn,
    activeTurnRole: "insurgent",
    galactic: null,
    runCheckpoint: false,
    playerTurnEnded: true,
    terminal: false,
  };
}

/**
 * Natural healing before advancing past `turn_end_heal` (T1) or `active_healing` (T2/T3):
 * clears `wounds = 0` for eligible `role` operatives with `actedThisTurn === false`.
 */
function applyForwardModelNaturalHealing(
  environs: RulesState["environs"],
  role: Role,
): RulesState["environs"] {
  let nextEnvirons: Record<EnvironId, RulesEnvironState> | null = null;
  for (const [eid, env] of Object.entries(environs)) {
    let envChanged = false;
    const nextOps = env.operatives.map((op) => {
      if (
        op.role === role &&
        op.wounds > 0 &&
        !op.actedThisTurn &&
        (op.lane === "mission_stack" || op.lane === "military_stack" || op.lane === "prisoner")
      ) {
        envChanged = true;
        return { ...op, wounds: 0 };
      }
      return op;
    });
    if (envChanged) {
      if (nextEnvirons === null) {
        nextEnvirons = { ...environs };
      }
      nextEnvirons[eid] = { ...env, operatives: nextOps };
    }
  }
  return nextEnvirons ?? environs;
}

/**
 * Resets `actedThisTurn = false` for all operatives of `role` when their player turn ends.
 */
function resetOperativesActedThisTurn(
  environs: RulesState["environs"],
  role: Role,
): RulesState["environs"] {
  let nextEnvirons: Record<EnvironId, RulesEnvironState> | null = null;
  for (const [eid, env] of Object.entries(environs)) {
    let envChanged = false;
    const nextOps = env.operatives.map((op) => {
      if (op.role === role && op.actedThisTurn) {
        envChanged = true;
        return { ...op, actedThisTurn: false };
      }
      return op;
    });
    if (envChanged) {
      if (nextEnvirons === null) {
        nextEnvirons = { ...environs };
      }
      nextEnvirons[eid] = { ...env, operatives: nextOps };
    }
  }
  return nextEnvirons ?? environs;
}

/**
 * Clears temporary `disabledThisPhase = false` across all operatives when advancing phases (5068903253).
 */
function clearOperativesDisabledThisPhase(
  environs: RulesState["environs"],
): RulesState["environs"] {
  let nextEnvirons: Record<EnvironId, RulesEnvironState> | null = null;
  for (const [eid, env] of Object.entries(environs)) {
    let envChanged = false;
    const nextOps = env.operatives.map((op) => {
      if (op.disabledThisPhase) {
        envChanged = true;
        return { ...op, disabledThisPhase: false };
      }
      return op;
    });
    if (envChanged) {
      if (nextEnvirons === null) {
        nextEnvirons = { ...environs };
      }
      nextEnvirons[eid] = { ...env, operatives: nextOps };
    }
  }
  return nextEnvirons ?? environs;
}

function resumeBattle<S extends RulesState>(next: S, area: RulesEnvironState,
  ordinal: RulesState["activeDecisionOrdinal"], chance: ChanceSource, events: ForwardModelEvent[]): ForwardStepResult<S> {
  const survivors = (["insurgent", "hegemony"] as const).filter(role =>
    area.unitIds.some(uid => next.units[uid]?.role === role && next.units[uid]!.environCombat > 0));
  const attacker = survivors[0];
  const exposed = area.operatives.filter(o => o.lane === "military_stack" && o.role !== attacker);
  if (survivors.length === 1 && attacker && exposed.length) {
    return { state: { ...next, postLossEnvironId: area.id, hasActiveDecision: true,
      activeDecisionKind: "opcombat.engage", activeDecisionOwnerRole: attacker,
      activeDecisionOrdinal: (ordinal ?? 0) + 1,
      operativeCombatContext: { source: "squad", environId: area.id, round: 1,
        attackerIds: ["squad_" + attacker], defenderIds: exposed.map(o => o.id),
        allowedModes: ["firefight"], passAllowed: false } }, events, terminal: false, outcome: null };
  }
  return finishLossCombat(next, area, chance, events);
}

function finishLossCombat<S extends RulesState>(state: S, area: RulesEnvironState, chance: ChanceSource,
  events: ForwardModelEvent[]): ForwardStepResult<S> {
  let ops = area.operatives;
  for (const role of ["insurgent", "hegemony"] as const) {
    if (area.unitIds.some(id => state.units[id]?.role === role && state.units[id]!.environCombat > 0)) continue;
    ops = applyMissionStackContagion(ops.map(o => o.role === role && o.lane === "military_stack"
      ? { ...o, lane: "mission_stack" } : o), role);
  }
  const next: S = { ...state, postLossEnvironId: null, environs: { ...state.environs, [area.id]: { ...area, operatives: ops } } };
  if (state.rebellion?.inCombat) return continueRebellion<S>({ ...next,
    rebellion: { ...state.rebellion, inCombat: false } }, chance, events);
  return { state: next, events, terminal: false, outcome: null };
}

function grantPossession(area: RulesEnvironState, recipient: string, id: string): RulesEnvironState {
  return { ...area, operatives: area.operatives.map(op => op.id !== recipient ? op : {
    ...op, ownedPossessionIds: [...(op.ownedPossessionIds ?? []), id],
    possessionCount: (op.possessionCount ?? op.ownedPossessionIds?.length ?? 0) + 1,
  }) };
}

/**
 * Applies mission-stack detection contagion after landing in `dstEnv` (5069214193):
 * if any friendly `mission_stack` operative in the environ is detected, propagate `detected = true`
 * to all friendly `mission_stack` operatives in that environ (leaving `military_stack` untouched).
 */
function applyMissionStackContagion(
  operatives: RulesEnvironState["operatives"],
  role: Role,
): RulesEnvironState["operatives"] {
  const anyDetected = operatives.some(
    (op) => op.role === role && op.lane === "mission_stack" && op.detected,
  );
  if (!anyDetected) {
    return operatives;
  }
  let changed = false;
  const next = operatives.map((op) => {
    if (op.role === role && op.lane === "mission_stack" && !op.detected) {
      changed = true;
      return { ...op, detected: true };
    }
    return op;
  });
  return changed ? next : operatives;
}

function clearDecisionMetadata(state: RulesState): Partial<RulesState> {
  if (state.activeDecisionOwnerRole === undefined) {
    return { hasActiveDecision: false };
  }
  return {
    hasActiveDecision: false,
    ...(state.reorganizationContext ? { reorganizationContext: null } : {}),
    ...(state.reactionContext ? { reactionContext: null } : {}),
    ...(state.orderedCombatEnvironId ? { orderedCombatEnvironId: null } : {}),
    activeDecisionKind: null,
    activeDecisionOrdinal: null,
  };
}

function reconcileCustody<S extends RulesState>(state: S, events: ForwardModelEvent[]): S {
  for (const area of Object.values(state.environs)) {
    for (const prisoner of area.operatives) {
      if (prisoner.lane !== "prisoner") continue;
      const role = prisoner.role === "insurgent" ? "hegemony" : "insurgent";
      const env = state.environs[area.id]!;
      const guardUnitIds = env.unitIds.filter(id => state.units[id]?.role === role);
      const eligibleGuardIds = [
        ...env.operatives.filter(op => op.role === role &&
          (op.lane === "mission_stack" || op.lane === "military_stack")).map(op => op.id),
        ...guardUnitIds,
      ];
      // Observations redact a guard that is a concealed unit. It holds the prisoner while any captor unit remains.
      if (prisoner.guardedById ? eligibleGuardIds.includes(prisoner.guardedById) : guardUnitIds.length > 0) continue;
      const context = { prisonerId: prisoner.id, environId: env.id, eligibleGuardIds };
      if (eligibleGuardIds.length) return { ...state, hasActiveDecision: true,
        activeDecisionOwnerRole: role, activeDecisionKind: "custody.assignGuard",
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1, prisonerContext: context };
      const operatives = applyMissionStackContagion(env.operatives.map(op => op.id === prisoner.id
        ? { ...op, guardedById: null, lane: "mission_stack" } : op), prisoner.role);
      state = { ...state, environs: { ...state.environs, [env.id]: { ...env, operatives } } };
      events.push({ kind: "custody.prisoner_freed", data: { ...context, reason: "no_guard_remaining" } });
    }
  }
  if (state.tier === "province" && state.province) {
    for (const stack of [...Object.values(state.province.orbits), ...state.province.driftStacks]) {
      for (const op of stack.operatives) {
        if (op.lane !== "prisoner") continue;
        const owner = oppositeRole(op.role);
        const eligibleGuardIds = guardOptions(state, op.id, owner);
        if (op.guardedById && eligibleGuardIds.includes(op.guardedById)) continue;
        if (!op.guardedById && stack.military.some(m => m.role === owner && m.kind === "concealed_stack")) continue;
        if (eligibleGuardIds.length) return { ...state, hasActiveDecision: true, activeDecisionOwnerRole: owner,
          activeDecisionKind: "custody.assignGuard", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          prisonerContext: { prisonerId: op.id, eligibleGuardIds, ...("planetId" in stack ?
            { planetId: stack.planetId } : { driftStackId: stack.id }) } };
        state = updateOperators(state, o => o.id === op.id ? { ...o, lane: "mission_stack", guardedById: null } : o);
      }
    }
  }
  if (state.phase === "reaction" && state.tier === "star_system") {
    const eligibleDestinationIds = Object.values(state.environs).filter(env =>
      env.unitIds.some(id => state.units[id]?.role === state.activeTurnRole) ||
      env.operatives.some(op => op.role === state.activeTurnRole && op.lane === "mission_stack" && op.detected)
    ).map(env => env.id).sort();
    if (eligibleDestinationIds.length) return { ...state, hasActiveDecision: true,
      activeDecisionKind: "reaction.move", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
      activeDecisionOwnerRole: state.activeTurnRole === "insurgent" ? "hegemony" : "insurgent",
      reactionContext: { eligibleDestinationIds, usedMoverIds: [] } };
  }
  return state;
}

/**
 * Shared phase-advancement transition used by `advance_phase`, `pass`,
 * `{ pass: true }` / `{ done: true }` on optional phase actions, and `missions.drawOrStop` (`stop`).
 */
function advancePhaseStep<S extends RulesState>(
  state: S,
  chance: ChanceSource,
  events: ForwardModelEvent[],
): ForwardStepResult<S> {
  // Resolve one stack at a time before movement ends.
  if (["movement", "surface_movement_and_landings", "interplanetary_movement"].includes(state.phase)) {
    for (const id of Object.keys(state.environs).sort()) {
      const env = state.environs[id]!;
      if (env.size === undefined) continue;
      const friendly = env.unitIds.filter(id => state.units[id]?.role === state.activeTurnRole &&
        (state.tier !== "province" || state.units[id]?.unitClass !== "specialist_ambush"));
      const usage = state.tier === "province" ? stacking(state, id, state.activeTurnRole) : friendly.length;
      if (usage <= env.size) continue;
      const count = usage - env.size;
      return { state: { ...state, ...clearDecisionMetadata(state), obsSeq: state.obsSeq + 1,
        hasActiveDecision: true, activeDecisionKind: "stack.overflow", activeDecisionOwnerRole: state.activeTurnRole,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        lossContext: { context: "stack_overflow", environId: env.id, eligibleUnitIds: friendly,
          lossCeiling: count, maxFeasibleRemoval: count } }, events, terminal: false, outcome: null };
    }
  }
  const next = nextPhaseForTier(state);
  if (state.combatBoosts?.length) {
    const stats = { ...state.operativeStatsById };
    const combatBoosts = state.combatBoosts.filter(boost => {
      if (next.turn < boost.turn || next.phase !== boost.phase) return true;
      const op = stats[boost.id];
      if (op) stats[boost.id] = { ...op, combat: op.combat - boost.delta };
      return false;
    });
    state = { ...state, operativeStatsById: stats, combatBoosts };
  }
  if (next.phase !== state.phase || next.turn !== state.turn) {
    state = expireStatModifiers(state, ["phase", "until_next_same_segment"], next.turn, next.phase);
  }
  if (state.tier === "province" && state.province && next.runCheckpoint && state.hq.inTransitDestinationEnvironId)
    state = provinceCourierCheckpoint(state, chance);
  let nextHq = state.hq;
  let nextEnvirons = state.environs;
  let nextPlanets = state.planets;

  if (next.phase !== state.phase && ["mission", "missions", "active_missions"].includes(state.phase)) {
    const planets = { ...nextPlanets };
    for (const planet of Object.values(planets)) {
      if (planet.popularSurgeEnvironId !== null) planets[planet.id] = { ...planet, popularSurgeEnvironId: null };
    }
    nextPlanets = planets;
  }

  // 0. Natural healing before advancing past end-of-turn healing (`turn_end_heal` T1 / `end_of_player_turn` T2-T3)
  if ((state.phase === "turn_end_heal" || state.phase === "end_of_player_turn") &&
      state.activeDecisionKind !== "turn.replaceTransport") {
    nextEnvirons = applyForwardModelNaturalHealing(nextEnvirons, state.activeTurnRole);
  }

  // 0b. Clear temporary `disabledThisPhase` across all operatives at phase boundaries (5068903253)
  if (next.phase !== state.phase) {
    nextEnvirons = clearOperativesDisabledThisPhase(nextEnvirons);
  }

  // 1. Relocation destination recheck & completion strictly BEFORE victory evaluation
  if (
    next.runCheckpoint &&
    state.hq.mode === "relocatable_extension" &&
    state.hq.inTransitDestinationEnvironId !== null
  ) {
    const dstEnvId = state.hq.inTransitDestinationEnvironId;
    const dstEnv = nextEnvirons[dstEnvId];
    const destinationOccupiedByHegemony =
      dstEnv === undefined ||
      dstEnv.unitIds.some((uid) => state.units[uid]?.role === "hegemony");

    if (destinationOccupiedByHegemony) {
      const interruptionCooldown = state.tier === "galactic" ? 4 : 2;
      nextHq = {
        ...state.hq,
        inTransitDestinationEnvironId: null,
        inTransitDestinationPlanetId: null,
        departureDetected: false,
        cooldownRemainingPlayerTurns: interruptionCooldown,
      };
    } else {
      const observers = Object.values(nextEnvirons).some(env => env.planetId === dstEnv.planetId &&
        (env.unitIds.some(id => state.units[id]?.role === "hegemony") ||
          env.operatives.some(op => op.role === "hegemony" && (op.lane === "mission_stack" || op.lane === "military_stack"))));
      const arrivalDetected = (state.tier !== "galactic" || observers) &&
        chance.resolve(makeBernoulliNode("hq_arr_" + dstEnvId, state.tier === "galactic" ? 1 / 6 : 0.25));
      const keepRevealed = state.hq.hqRevealed && (state.hq.departureDetected || arrivalDetected);
      let nextFacts = state.hq.immutableFacts;
      // Record generic planet-level arrival detection independently of HQ confirmation (5068952589)
      if (arrivalDetected) {
        nextFacts = appendHqTransportFact(
          nextFacts,
          state,
          "detected_transport_arrival",
          state.hq.inTransitDestinationPlanetId,
        );
      }
      if (keepRevealed) {
        nextFacts = appendHqConfirmedFactFrom(
          nextFacts,
          state,
          dstEnvId,
          state.hq.inTransitDestinationPlanetId,
        );
      }
      nextHq = {
        ...state.hq,
        locationEnvironId: dstEnvId,
        locationPlanetId: state.hq.inTransitDestinationPlanetId,
        inTransitDestinationEnvironId: null,
        inTransitDestinationPlanetId: null,
        departureDetected: false,
        hqRevealed: keepRevealed,
        immutableFacts: nextFacts,
      };
    }
  }

  // 1b. Control checkpoint Note 1 interphase conversion (end of Hegemony player turn)
  if (
    next.runCheckpoint ||
    (state.tier === "star_system" && state.phase === "interphase" && state.activeTurnRole === "hegemony")
  ) {
    nextPlanets = recomputePlanetsControl(
      state,
      nextPlanets,
      nextEnvirons,
      state.units,
      state.planetOrder,
      true,
    );
  }

  // 2. End-of-Player-Turn cooldown decrement & operative actedThisTurn reset
  if (state.tier === "province" ? state.phase === "control_checkpoint_cooldown" ||
      (state.phase === "end_of_player_turn" && state.activeTurnRole === "insurgent") : next.playerTurnEnded) {
    nextEnvirons = resetOperativesActedThisTurn(nextEnvirons, state.activeTurnRole);
    if (nextHq.cooldownRemainingPlayerTurns > 0) {
      nextHq = {
        ...nextHq,
        cooldownRemainingPlayerTurns: Math.max(0, nextHq.cooldownRemainingPlayerTurns - 1),
      };
    }
  }

  // 2b. Evaluate instant victory at checkpoints (5068456335) BEFORE waiting for turnLimit
  const shouldCheckInstantVictory = state.tier === "province" ? state.phase === "control_checkpoint_victory" :
    ["movement", "military_combat", "search", "opposing_search", "mission"].includes(state.phase) ||
    next.runCheckpoint ||
    state.phase === "turn_end_heal" ||
    state.phase === "interphase" ||
    state.phase === "control_checkpoint_victory" ||
    state.phase === "mid_turn_checkpoint" ||
    state.phase === "end_of_turn_checkpoint";

  if (shouldCheckInstantVictory) {
    const evalState: RulesState = {
      ...state,
      planets: nextPlanets,
      environs: nextEnvirons,
      hq: nextHq,
    };
    const timing: "active_turn" | "interphase" =
      state.phase === "interphase" ||
      state.phase === "control_checkpoint_victory" ||
      state.phase === "mid_turn_checkpoint" ||
      state.phase === "end_of_turn_checkpoint" ||
      next.runCheckpoint
        ? "interphase"
        : "active_turn";
    const instantOutcome = evaluateForwardModelInstantVictory(evalState, timing);
    if (instantOutcome !== null) {
      const nextState = {
        ...state,
        ...clearDecisionMetadata(state),
        obsSeq: state.obsSeq + 1,
        turn: next.turn,
        phase: "game_over",
        activeTurnRole: next.activeTurnRole,
        planets: nextPlanets,
        environs: nextEnvirons,
        galactic: next.galactic,
        hq: nextHq,
        waitingOn: [],
        hasActiveDecision: false,
        terminalOutcome: instantOutcome,
      } as S;
      events.push({
        kind: "game.ended",
        data: { reason: instantOutcome.reason, winner: instantOutcome.winner },
      });
      return { state: nextState, events, terminal: true, outcome: instantOutcome };
    }
  }

  // 3. Terminal evaluation using real victorySchedule (after Note 1 control updates)
  if (next.terminal) {
    const evalState: RulesState = {
      ...state,
      planets: nextPlanets,
      environs: nextEnvirons,
      hq: nextHq,
    };
    const outcome = evaluateForwardModelVictory(evalState, "turn_limit_vp");
    const nextState = {
      ...state,
      ...clearDecisionMetadata(state),
      obsSeq: state.obsSeq + 1,
      turn: next.turn,
      phase: "game_over",
      activeTurnRole: next.activeTurnRole,
      planets: nextPlanets,
      environs: nextEnvirons,
      galactic: next.galactic,
      hq: nextHq,
      waitingOn: [],
      hasActiveDecision: false,
      terminalOutcome: outcome,
    } as S;
    events.push({ kind: "game.ended", data: { reason: outcome.reason, winner: outcome.winner } });
    return { state: nextState, events, terminal: true, outcome };
  }

  const nextState = {
    ...state,
    ...clearDecisionMetadata(state),
    obsSeq: state.obsSeq + 1,
    turn: next.turn,
    phase: next.phase,
    activeTurnRole: next.activeTurnRole,
    planets: nextPlanets,
    environs: nextEnvirons,
    galactic: next.galactic,
    hq: nextHq,
    ...(state.movedUnitIds !== undefined && next.phase !== state.phase
      ? { movedUnitIds: [] }
      : {}),
    ...(state.movedOperativeIds !== undefined && next.phase !== state.phase
      ? { movedOperativeIds: [] }
      : {}),
    ...(state.resolvedCombatEnvironIds !== undefined && next.phase !== state.phase
      ? { resolvedCombatEnvironIds: [] }
      : {}),
    ...(state.phasingDeclinedCombatEnvironIds !== undefined && next.phase !== state.phase
      ? { phasingDeclinedCombatEnvironIds: [] }
      : {}),
    ...(state.eventOptOuts && next.activeTurnRole !== state.activeTurnRole && { eventOptOuts: [] }),
    ...(state.consumedSearcherIds && next.phase !== state.phase && { consumedSearcherIds: [] }),
    ...(state.resolvedSearchKeys !== undefined && next.phase !== state.phase
      ? { resolvedSearchKeys: [] }
      : {}),
    ...(state.taxationResolvedThisTurn !== undefined && next.turn > state.turn
      ? { taxationResolvedThisTurn: false }
      : {}),
  } as S;
  events.push({ kind: "phase.advanced", data: { turn: next.turn, phase: next.phase } });
  const moving = ["movement", "character_movement", "surface_movement_and_landings", "interplanetary_movement"].includes(state.phase);
  return { state: moving ? reconcileCustody(nextState, events) : nextState, events, terminal: false, outcome: null };
}

/**
 * Whole-unit casualty fulfillment: selects whole units maximizing fulfilled strength
 * WITHOUT exceeding `lossPoints` (0-1 knapsack for small stacks, fast greedy fallback).
 */
function selectWholeUnitCasualties(
  units: readonly RulesUnitState[],
  lossPoints: number,
): readonly UnitId[] {
  if (lossPoints <= 0 || units.length === 0) {
    return [];
  }
  const eligible = units.filter((u) => u.environCombat > 0 && u.environCombat <= lossPoints);
  if (eligible.length === 0) {
    return [];
  }

  // Exact DP over integer capacity <= lossPoints (lossPoints is at most 8 on CRT!)
  const cap = Math.min(lossPoints, 64);
  const bestSum = new Int32Array(cap + 1);
  const bestChoice: (readonly UnitId[])[] = Array.from({ length: cap + 1 }, () => []);

  for (const unit of eligible) {
    const w = unit.environCombat;
    for (let c = cap; c >= w; c -= 1) {
      const cand = bestSum[c - w]! + w;
      if (cand > bestSum[c]!) {
        bestSum[c] = cand;
        bestChoice[c] = [...bestChoice[c - w]!, unit.id];
      }
    }
  }
  return bestChoice[cap]!;
}

function subversionChoices(
  effect: Extract<Effect, { kind: "subvert_enemy_units" }>,
  enemies: readonly RulesUnitState[],
  templates: RulesState["unitTemplates"],
): Map<string, RulesUnitState[]> {
  const removals = new Map<string, RulesUnitState[]>();
  for (const opt of effect.removeOptions) {
    const matching = enemies.filter(u =>
      templates?.find(t => t.id === u.templateId)?.category === opt.unitCategory);
    const collect = (start: number, chosen: RulesUnitState[]) => {
      if (chosen.length === opt.count) {
        removals.set(JSON.stringify(chosen.map(u => u.id)), chosen);
        return;
      }
      for (let i = start; i <= matching.length - (opt.count - chosen.length); i++) {
        collect(i + 1, [...chosen, matching[i]!]);
      }
    };
    collect(0, []);
  }

  return removals;
}

function continueRebellion<S extends RulesState>(
  state: S, chance: ChanceSource, events: ForwardModelEvent[],
): ForwardStepResult<S> {
  const pending = state.rebellion!;
  const next: S = { ...state, ...clearDecisionMetadata(state), obsSeq: state.obsSeq + 1 };
  if (pending.placements.length || pending.battles.length) {
    return { state: { ...next, hasActiveDecision: true, activeDecisionOwnerRole: "insurgent",
      activeDecisionKind: pending.placements.length ? "rebellion.purchase" : "rebellion.attack",
      activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 },
      events, terminal: false, outcome: null };
  }
  const finished: S = { ...next, rebellion: null, planets: recomputePlanetsControl(
    state, state.planets, state.environs, state.units, [pending.planetId]) };
  if (state.pendingBankGroupIds?.length) {
    return { state: { ...finished, hasActiveDecision: true, activeDecisionOwnerRole: state.activeTurnRole,
      activeDecisionKind: "missions.bankOrContinue", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 },
      events, terminal: false, outcome: null };
  }
  if (pending.bonusPending) {
    return { state: { ...finished, hasActiveDecision: true, activeDecisionOwnerRole: state.activeTurnRole,
      activeDecisionKind: "missions.bonusOrder", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 },
      events, terminal: false, outcome: null };
  }
  if (!pending.cleanupEnvironId) return { state: finished, events, terminal: false, outcome: null };
  const result = step(finished, { type: "missions.drawOrStop",
    data: { decision: "stop", environId: pending.cleanupEnvironId } }, chance);
  return { ...result, events: [...events, ...result.events] };
}

function missionRank(group: RulesEnvironState["missionGroups"][number] & { creationOrdinal?: number }) {
  return group.creationOrdinal ?? group.creationRank ?? Infinity;
}

function beginProvinceDraw<S extends RulesState>(state: S, env: RulesEnvironState, events: ForwardModelEvent[]): ForwardStepResult<S> {
  const province = state.province!;
  const missionDraw = { environId: env.id, drawCount: 0, drawLimit: env.size ?? 1 };
  events.push({ kind: "missions.environChosen", data: missionDraw });
  return { state: { ...state, obsSeq: state.obsSeq + 1, missionDraw,
    hasActiveDecision: true, activeDecisionOwnerRole: state.activeTurnRole,
    activeDecisionKind: "missions.drawOrStop", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
    province: { ...province, missionSelectionContinuation: { ...province.missionSelectionContinuation,
      stage: "resolving", selectedEnvironId: env.id, assignRetryCount: 0,
      completedEnvironIds: [...new Set([...(province.missionSelectionContinuation?.completedEnvironIds ?? []),env.id])],
      remainingEnvironIds: (province.missionSelectionContinuation?.remainingEnvironIds ?? []).filter(id => id !== env.id) } } }, events, terminal: false, outcome: null };
}

function resumeProvinceMissions<S extends RulesState>(state: S, chance: ChanceSource,
  events: ForwardModelEvent[]): ForwardStepResult<S> {
  if (state.hasActiveDecision) return { state, events, terminal: false, outcome: null };
  const province = state.province!;
  const prior = province.missionSelectionContinuation;
  const completed = new Set(prior?.completedEnvironIds);
  const role = state.activeTurnRole;
  const all = Object.values(state.environs);
  const areas = all.filter(e => !completed.has(e.id));
  const existing = all.filter(e => e.missionGroups.some(g => g.role === role && !g.aborted));
  const remainingEnvironIds = areas.filter(e => prior?.remainingEnvironIds?.length ? prior.remainingEnvironIds.includes(e.id) :
    e.operatives.some(o => o.role === role && o.lane === "mission_stack" && !o.disabledThisPhase && !o.actedThisTurn) ||
    (role === "insurgent" && e.hasInsurgentCamp && state.turn >= (e.campUsableTurn ?? 0))).map(e => e.id);
  const eligibleEnvironIds = existing.length ? existing.map(e => e.id) : remainingEnvironIds;
  const next: S = { ...state, province: { ...province, missionSelectionContinuation: { ...prior,
    stage: existing.length ? "resolve_existing" : "choose_environ", selectedEnvironId: null,
    remainingEnvironIds, eligibleEnvironIds, assignRetryCount: 0 } } };
  const outcome = evaluateForwardModelInstantVictory(next, "active_turn");
  if (outcome) return { state: { ...next, phase: "game_over", terminalOutcome: outcome, waitingOn: [] },
    events, terminal: true, outcome };
  if (!eligibleEnvironIds.length) return advancePhaseStep(next, chance, events);
  return { state: { ...next, hasActiveDecision: true, activeDecisionKind: "missions.chooseEnviron",
    activeDecisionOwnerRole: role, activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 },
    events, terminal: false, outcome: null };
}

function stacking(state: RulesState, id: string, role: Role) {
  return computeEnvironStackingUsage(Object.values(state.units).map(u => ({ ...u, status: u.status ?? "on_map" })), id, role);
}

function placeWithheldRebellionUnits<S extends RulesState>(state: S): S {
  if (!state.withheldRebels?.length || state.activeTurnRole !== "insurgent") return state;
  const units = { ...state.units }, environs = { ...state.environs };
  const withheldRebels: RulesUnitState[] = [];
  const changed = new Set<string>();
  for (const u of state.withheldRebels) {
    const env = environs[u.environId];
    if (!env || (u.unitClass !== "specialist_ambush" && stacking({ ...state, units }, env.id, u.role) >= (env.size ?? Infinity))) {
      withheldRebels.push(u);
      continue;
    }
    units[u.id] = { ...u, status: "on_map" };
    environs[env.id] = { ...env, unitIds: [...env.unitIds, u.id] };
    changed.add(env.planetId);
  }
  return { ...state, units, environs, withheldRebels,
    planets: recomputePlanetsControl(state, state.planets, environs, units, [...changed]) };
}

/** Dispatch the submitted hub action while preserving the branded simulation subtype. */
export function step<S extends RulesState>(state: S, action: ActionPayload, chance: ChanceSource,
  rules?: PublicRules): ForwardStepResult<S> {
  if (state.tier !== "province" || state.terminalOutcome) return stepCore(state, action, chance);
  if (rules) state = { ...state, ruleset: rules.ruleset, unitTemplates: rules.catalog.units,
    encounterSystems: rules.catalog.systems, possessions: rules.catalog.possessions,
    transports: rules.catalog.transports, characters: rules.catalog.substituteTemplates?.length
      ? [...rules.catalog.characters, ...rules.catalog.substituteTemplates] : rules.catalog.characters,
    ...(rules.catalog.sovereigns && { sovereignDefs: rules.catalog.sovereigns }),
    ...(rules.ruleset.tableOverrides && { tableOverrides: rules.ruleset.tableOverrides }),
    ...(action.type === "missions.assign" && { missionDefsByKey: Object.fromEntries(rules.catalog.missions.filter(m =>
      m.availableTiers.includes("province") && (m.locationScope ?? "environ") === "environ").map(m => [m.role + ":" + m.code,m])) }),
    victoryConditionAst: rules.catalog.victoryConditionAst ?? state.victoryConditionAst };
  if (state.province && state.phase === "interplanetary_movement" && state.withheldRebels?.length)
    state = placeWithheldRebellionUnits(state);
  const result = (state.province && provinceAction(state, action, chance, rules)) ?? stepCore(state, action, chance);
  let next = result.state;
  const province = next.province;
  if (!province) return result;
  if (state.economy && next.economy !== state.economy && next.hq?.mode === "relocatable_extension")
    next = { ...next, hq: { ...next.hq, insurgentPrivateBalance: next.economy.forcePointsByRole.insurgent } };
  if (next.phase === state.phase && next.turn === state.turn && next.activeTurnRole === state.activeTurnRole) {
    if (!next.hasActiveDecision && next !== state && !next.missionDraw && !next.phase.startsWith("setup") &&
        !next.phase.startsWith("control_checkpoint") && !next.pendingCombatLosses) {
      const outcome = evaluateForwardModelInstantVictory(next, "active_turn");
      if (outcome) return { state: { ...next, phase: "game_over", terminalOutcome: outcome, waitingOn: [],
        province: { ...province, clock: { ...province.clock, phase: "game_over", strategicStage: "game_over" } } },
        events: [...result.events, { kind: "game.ended", data: { winner: outcome.winner, reason: outcome.reason } }],
        terminal: true, outcome };
    }
    return next === result.state ? result : { ...result, state: next };
  }
  if (state.phase === "control_checkpoint_cleanup") next = { ...next,
    economy: { ...next.economy, forcePointsByRole: { insurgent: 0, hegemony: 0 } },
    hq: { ...next.hq, insurgentPrivateBalance: 0 } };
  const phase = next.phase as RulesProvinceState["clock"]["phase"];
  const handover = next.activeTurnRole !== state.activeTurnRole || next.turn !== state.turn;
  next = { ...next, province: { ...province, clock: { ...province.clock, phase, activeRole: next.activeTurnRole,
    turnSlot: next.activeTurnRole === "hegemony" && !phase.startsWith("setup") ? 2 : 1,
    segment: phase.startsWith("setup") ? "setup" : phase.startsWith("control_checkpoint") ? "control_checkpoint" :
      phase === "reinforcements_and_fp" ? "reinforcements" : next.activeTurnRole + "_turn",
    playerTurnOrdinal: state.phase.startsWith("setup") ? 1 : province.clock.playerTurnOrdinal + Number(handover),
    strategicStage: phase === "game_over" ? "game_over" : phase.startsWith("control_checkpoint") ? "control_checkpoint" :
      phase.startsWith("setup") ? "setup" : phase === "reinforcements_and_fp" ? "reinforcements" : "player_turn" },
    ...(handover && { interceptionConsumedUnitIdsThisTurn: [], attackedPdbUnitIdsThisTurn: [],
      repairedPossessionIdsThisTurn: [], openFleetBattleFoughtPlanetIds: [] }),
    ...(next.turn !== state.turn && { pdbUpgradesThisTurn: {} }),
    ...(state.phase === "control_checkpoint_cleanup" && { currentTurnAccrualByRole: {} }),
    hqSearchGroupsUsedThisPhase: [], searchersConsumedThisPhase: [], closedHqSweepEnvironIds: [],
    ...(phase !== "active_missions" && { missionSelectionContinuation: null }) } };
  if (phase === "reinforcements_and_fp") {
    const role = next.activeTurnRole;
    const schedule = (rules?.catalog.provinceSetup ?? province.provinceSetup)?.recurringFpSchedule;
    if (schedule) {
      let amount = 0;
      if (schedule.mode === "controlled_planet_fp_sum") {
        if (next.turn !== 1 || !schedule.turn1Zero) amount = Math.min(schedule.cap ?? Infinity,
          (next.encounterSystems ?? []).flatMap(s => s.planets).reduce((sum,w) =>
            next.planets[w.id]?.controlState === role + "_controlled" ? sum + (w.forcePointValue ?? 0) : sum, 0));
      } else {
        const plan = schedule[role], ins = schedule.insurgent, burst = ins.burstTurn;
        amount = plan.overridesByTurn?.[next.turn] ?? (next.turn === 1 ? plan.turn1 : role !== "insurgent" || !burst ?
          plan.perTurnAfterTurn1 ?? 0 : next.turn === burst.turn ? burst.fp :
          next.turn < burst.turn ? ins.preBurstPerTurn ?? 0 : ins.perTurnAfterBurst ?? 0);
      }
      const balance = next.economy.forcePointsByRole[role] + amount;
      next = { ...next, economy: { ...next.economy, forcePointsByRole: { ...next.economy.forcePointsByRole, [role]: balance } },
        province: { ...next.province, currentTurnAccrualByRole: { ...province.currentTurnAccrualByRole, [role]: amount } },
        ...(role === "insurgent" && { hq: { ...next.hq, insurgentPrivateBalance: balance } }) };
    }
  }
  if (state.phase === "end_of_player_turn" || state.phase === "control_checkpoint_cooldown") {
    next = updateOperators(next, op => op.actedThisTurn ? { ...op, actedThisTurn: false } : op);
    next = { ...next, eventOptOuts: [], province: { ...next.province, itemRespondOptOutsByRole: {},
      sovereigns: next.province!.sovereigns.map(s => ({ ...s, performedActiveActionThisTurn: false })) } };
  }
  if (phase === "interplanetary_movement") next = placeWithheldRebellionUnits(next);
  if (phase === "setup_hq_select") next = { ...next, hasActiveDecision: true, activeDecisionKind: "hq.setupSelect",
    activeDecisionOwnerRole: "insurgent", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0)+1 };
  if (phase === "active_missions" && !next.hasActiveDecision)
    return resumeProvinceMissions(next, chance, [...result.events]);
  return { ...result, state: next };
}

type Operative = RulesEnvironState["operatives"][number];
type Draft = Readonly<Record<string, unknown>>;
const idsOf = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

function updateOperators<S extends RulesState>(state: S, change: (op: Operative) => Operative): S {
  const p = state.province!;
  function update<T extends { operatives: readonly Operative[] }>(area: T): T {
    const ops = area.operatives.map(change);
    return ops.some((o,i) => o !== area.operatives[i]) ? { ...area, operatives: ops } : area;
  }
  return { ...state, environs: Object.fromEntries(Object.entries(state.environs).map(([k,e]) => [k, update(e)])),
    province: { ...p, orbits: Object.fromEntries(Object.entries(p.orbits).map(([k,e]) => [k, update(e)])),
      driftStacks: p.driftStacks.map(update) } };
}

function guardOptions(state: RulesState, prisonerId: string, role: Role) {
  const areas = [...Object.values(state.environs), ...Object.values(state.province!.orbits), ...state.province!.driftStacks];
  const area = areas.find(a => a.operatives.some(o => o.id === prisonerId && o.role !== role && o.lane === "prisoner"));
  if (!area) return [];
  const guards = area.operatives.filter(o => o.role === role && (o.lane === "mission_stack" || o.lane === "military_stack")).map(o => o.id);
  if ("unitIds" in area) return guards.concat(area.unitIds.filter(id => state.units[id]?.role === role));
  for (const m of area.military) if (m.kind === "revealed_unit" && m.role === role) guards.push(m.unitId);
  if ("planetId" in area) for (const u of Object.values(state.units))
    if (u.planetId === area.planetId && u.status === "in_orbit" && u.role === role) guards.push(u.id);
  return [...new Set(guards)];
}

function moveProvinceStack<S extends RulesState>(state: S, ids: string[], actors: string[], dest: Draft): S {
  const province = state.province!;
  const moving = new Set(ids);
  const people = new Set(actors);
  const units = { ...state.units }, environs = { ...state.environs }, orbits = { ...province.orbits };
  const passengers: Operative[] = [];
  const changed = new Set<string>();
  const target = dest["kind"] === "environ" ? environs[String(dest["environId"])] : undefined;
  const drift = dest["kind"] === "drift";
  const planetId = target?.planetId ?? String(dest["planetId"]);
  const systemId = String(dest["systemId"]);
  const removing = dest["kind"] === "eliminated";
  const take = (ops: readonly Operative[]) => ops.filter(o => {
    if (removing) return true;
    if (!people.has(o.id) && !(o.guardedById && (moving.has(o.guardedById) || people.has(o.guardedById))) &&
        !moving.has(String("currentMilitaryUnitId" in o ? o.currentMilitaryUnitId : ""))) return true;
    passengers.push({ ...o, environId: target?.id ?? null });
    return false;
  });
  const keep = (m: RulesProvinceState["orbits"][string]["military"][number]) =>
    m.kind !== "revealed_unit" || !moving.has(m.unitId);
  for (const env of Object.values(environs)) {
    const operatives = take(env.operatives), unitIds = env.unitIds.filter(id => !moving.has(id));
    if (operatives.length !== env.operatives.length || unitIds.length !== env.unitIds.length) {
      environs[env.id] = { ...env, operatives, unitIds };
      changed.add(env.planetId);
    }
  }
  for (const box of Object.values(orbits)) orbits[box.planetId] = { ...box,
    operatives: take(box.operatives), military: box.military.filter(keep) };
  const driftStacks = province.driftStacks.map(box => ({ ...box, operatives: take(box.operatives),
    military: box.military.filter(keep) })).filter(b => b.operatives.length || b.military.length);
  const status = removing ? "eliminated" : target ? "on_map" : drift ? "in_drift" : "in_orbit";
  const military = ids.flatMap(id => {
    const u = units[id];
    if (!u) return [];
    units[id] = { ...u, status, environId: target?.id ?? "", planetId: drift || target || removing ? null : planetId,
      driftSystemId: drift ? systemId : null, orbitalStackKind: status === "in_orbit" ? "unintercepted" : null };
    for (const cargo of u.loadedGroundUnitIds ?? []) if (units[cargo]) units[cargo] = { ...units[cargo]!,
      environId: target?.id ?? "", ...(removing && { status: "eliminated", carrierUnitId: null }) };
    return [{ kind: "revealed_unit" as const, unitId: id, templateId: u.templateId, role: u.role,
      status: drift ? "in_drift" as const : "in_orbit" as const,
      environCombat: u.environCombat, mobile: u.mobile, spaceCombat: u.spaceCombat ?? 0,
      ...(u.loadedGroundUnitIds && { loadedGroundUnitIds: u.loadedGroundUnitIds }) }];
  });
  const transports = passengers.flatMap(o => o.transportId ? [{ id: o.transportId, role: o.role,
    ownerOperativeId: o.id, damaged: !!o.transportDamaged }] : []);
  const ships = new Set(transports.map(t => t.id));
  for (const box of Object.values(orbits)) if (box.transports.some(t => ships.has(t.id)))
    orbits[box.planetId] = { ...box, transports: box.transports.filter(t => !ships.has(t.id)) };
  if (target) {
    const env = environs[target.id]!;
    environs[env.id] = { ...env, unitIds: [...env.unitIds, ...ids], operatives: [...env.operatives, ...passengers] };
    changed.add(env.planetId);
  } else if (drift) {
    driftStacks.push({ id: "drift_" + state.obsSeq, systemId, role: state.activeTurnRole, military,
      driftState: dest["deep"] ? "deep_drift" : "minor_drift", enteredPlayerTurnOrdinal: province.clock.playerTurnOrdinal,
      operatives: passengers, transports });
  } else if (!removing) {
    const box = orbits[planetId] ?? { planetId, military: [], operatives: [], transports: [], missionGroups: [] };
    orbits[planetId] = { ...box, transports: [...box.transports, ...transports], military: [...box.military, ...military], operatives: [...box.operatives, ...passengers] };
  }
  return { ...state, units, environs, province: { ...province, orbits, driftStacks },
    planets: recomputePlanetsControl(state, state.planets, environs, units, [...changed]) };
}

function operable(state: RulesState, id: string) {
  return state.tier !== "province" || !state.province?.inoperativePossessionIds?.includes(id);
}

function activateItem<S extends RulesState>(state: S, id: string, modeId: string,
  durability: PossessionMode["durability"], chance: ChanceSource, events: ForwardModelEvent[], key: string) {
  let brokeDown = false;
  if (durability.kind === "breakdown" && durability.rollCadence === "per_use") {
    const roll = chance.resolve(makeDieRollNode(key + "_breakdown_" + id, 6));
    brokeDown = durability.failOn.includes(roll);
    events.push({ kind: "possession.breakdown_roll", data: { possessionId: id, modeId, roll, brokeDown } });
  }
  const item = state.tier === "province" && state.possessions?.find(p => p.id === id);
  if (!item) return { state, spent: durability.kind === "single_use" ||
    (durability.kind === "breakdown" && brokeDown && durability.returnToDeck) };
  const result = resolveProvincePossessionDurability(item, durability, brokeDown);
  if (result.inoperative) state = setInoperative(state, id, true);
  if (result.zone === "removed") state = { ...state, unavailablePossessionIds:
    [...new Set([...(state.unavailablePossessionIds ?? []), id])] };
  return { state, spent: result.zone !== "owned" };
}

function activateDeclarations<S extends RulesState>(state: S, ids: string[], trigger: PossessionMode["trigger"],
  chance: ChanceSource, events: ForwardModelEvent[]) {
  const selectedModes = (state.possessions ?? []).flatMap(item => {
    if (!ids.includes(item.id) || !operable(state, item.id)) return [];
    const mode = item.modes.find(m => m.trigger === trigger);
    return mode ? [{ id: item.id, mode }] : [];
  });
  for (const { id, mode } of selectedModes) {
    const use = activateItem(state,id,mode.id,mode.durability,chance,events,trigger);
    state = use.spent ? updateOperators(use.state, op => op.ownedPossessionIds?.includes(id) ? stripPossession(op,id) : op) : use.state;
  }
  return { state, selectedModes };
}

function courierEncounter(state: RulesState, planetId: string, pilot: string, ship: string, detected: boolean,
  withdraw: boolean, chance: ChanceSource) {
  const planet = state.planets[planetId]!;
  const hostile = planet.actualController === "hegemony";
  const transport = state.transports?.find(t => t.id === ship);
  const orbitalUnits = Object.values(state.units).filter(u => u.role === "hegemony" && u.planetId === planetId &&
    u.status === "in_orbit").map(u => ({ unitId: u.id, spaceCombat: u.unitClass === "specialist_ambush" ? 0 : u.spaceCombat ?? 0,
      isIntercepting: u.orbitalStackKind === "interception" }));
  const profile = buildOrbitalDetectionProfile({ orbitalUnits, alreadyDetected: detected,
    pilotNavigation: state.pilotNavigationById[pilot] ?? 1, maneuver: transport?.maneuver ?? state.transportStatsById[ship]?.maneuver ?? 0,
    ignorePilotNavCap: transport?.ignorePilotNavCap ?? state.transportStatsById[ship]?.ignorePilotNavCap ?? false,
    pdbLevel: hostile ? planet.pdbLevel as PdbLevel : null,
    pdbStatus: hostile ? planet.pdbStatus === "up" ? "up" : "down" : "absent" });
  if (profile.skipped) return "undetected";
  const die = (name: string) => chance.resolve(makeDieRollNode("courier_" + name,6));
  const result = resolveOrbitalDetectionRoll(profile, die("detection"), state.tableOverrides);
  const damaged = Number(state.hq.inTransitCourierTransportId === ship && state.hq.departureOutcome === "detected_damaged");
  let hits = result.outcome === "E" ? 2 : Number(result.outcome === "Dd");
  if (result.specialAttack && hits + damaged < 2) {
    const strength = Math.max(0,...orbitalUnits.filter(u => !u.isIntercepting).map(u => u.spaceCombat));
    const defense = (transport?.shields ?? 0) + (!damaged && !hits && state.variantFlags.shipOffenseInDefensiveEncounters ?
      transport?.offense ?? 0 : 0);
    let col = differentialToOperativeColumnIndex(strength - defense);
    if (!withdraw || die("break") > lookupBreakOffThresholds(col,state.tableOverrides).active) {
      if (withdraw) col = Math.min(col + 1, OPERATIVE_CRT_COLUMNS.length - 1);
      hits += lookupOperativeCrtCell(col,die("fire"),state.tableOverrides).defenderWounds;
    }
  }
  return hits + damaged >= 2 ? "destroyed" : hits ? "detected_damaged" :
    result.outcome === "U" ? "undetected" : "detected_undamaged";
}

function provinceCourierCheckpoint<S extends RulesState>(state: S, chance: ChanceSource): S {
  const hq = state.hq;
  const dest = state.environs[hq.inTransitDestinationEnvironId!];
  const invalid = hq.interruptedPendingCheckpoint || !dest || dest.isHqEligible === false || dest.unitIds.some(id => state.units[id]?.role === "hegemony");
  const arrival = invalid ? "undetected" : courierEncounter(state, dest.planetId, hq.inTransitCourierPilotId!,
    hq.inTransitCourierTransportId!, !!hq.courierAlreadyDetected, !!hq.attemptBreakOffOnArrival, chance);
  const detected = arrival !== "undetected";
  const failed = invalid || arrival === "destroyed";
  const facts = [...hq.immutableFacts];
  let seq = hq.nextFactSeq ?? state.province!.nextFactSeq ?? facts.length + 1;
  const ordinal = state.province!.clock.playerTurnOrdinal;
  if (detected) facts.push(createTransportSighting(seq++, "arrival", state.turn, ordinal, dest!.planetId));
  const revealed = hq.hqRevealed && (hq.departureDetected || detected);
  if (!failed && revealed) facts.push(createHqFact(seq++, { kind: "hq_confirmed", turn: state.turn,
    playerTurnOrdinal: ordinal, planetId: dest.planetId, environId: dest.id }));
  const config = getHqCooldownConfig("province", state.ruleset);
  return { ...state, hq: { ...hq, nextFactSeq: seq, immutableFacts: facts,
    ...(!failed && { locationPlanetId: dest.planetId, locationEnvironId: dest.id, hqRevealed: revealed }),
    inTransitDestinationEnvironId: null, inTransitDestinationPlanetId: null, departureDetected: false,
    interruptedPendingCheckpoint: false, inTransitCourierPilotId: null, inTransitCourierTransportId: null,
    courierAlreadyDetected: false, departureOutcome: null,
    cooldownRemainingPlayerTurns: failed ? config.interruptedCooldown : hq.cooldownRemainingPlayerTurns } };
}

function provinceAction<S extends RulesState>(state: S, action: ActionPayload, chance: ChanceSource,
  rules?: PublicRules): ForwardStepResult<S> | undefined {
  const p = state.province!, d = action.data ?? {};
  function character(id: unknown) {
    if (typeof id !== "string") return undefined;
    const catalog = rules?.catalog ?? { characters: state.characters ?? [] };
    for (const area of [...Object.values(p.orbits), ...p.driftStacks, ...Object.values(state.environs)]) {
      const op = area.operatives.find(o => o.id === id);
      if (op) return resolveCharacterDef(catalog, op);
    }
    return resolveCharacterDefById(catalog, id);
  }
  const role = state.hasActiveDecision ? state.activeDecisionOwnerRole ?? state.activeTurnRole : state.activeTurnRole;
  const events: ForwardModelEvent[] = [];
  const same = { state, events, terminal: false, outcome: null };
  const done = (next: S, kind: S["activeDecisionKind"] = null, owner = role): ForwardStepResult<S> => ({
    state: { ...next, obsSeq: state.obsSeq + 1, hasActiveDecision: !!kind, activeDecisionKind: kind,
      activeDecisionOwnerRole: owner, activeDecisionOrdinal: kind ? (state.activeDecisionOrdinal ?? 0) + 1 : null },
    events, terminal: false, outcome: null });
  const ctx = state.leaderContext ?? state.reactionContext ?? state.lossContext ?? {};
  const planetId = String(d["planetId"] ?? ctx["planetId"]);
  const planet = state.planets[planetId];
  const orbit = p.orbits[planetId];
  const fleet = (side: Role) => Object.values(state.units).filter(u => u.planetId === planetId &&
    u.status === "in_orbit" && u.role === side);
  const fp = state.economy?.forcePointsByRole;
  const debit = (cost: number) => ({ ...state.economy, forcePointsByRole: { ...fp, [role]: fp[role] - cost } });
  const roll = (key: string) => chance.resolve(makeDieRollNode(key + "_" + state.obsSeq, 6));
  if (d["pass"] === true && /^(province|space|landing|hq)\./.test(action.type) &&
      !["space.nameLeader","space.combatPosture","landing.determinedAssault"].includes(action.type))
    return advancePhaseStep(state, chance, events);
  switch (action.type) {
    case "missions.chooseTarget": {
      const prompt = state.optionContext;
      if (prompt?.["targetKind"] !== "domino_targets") return undefined;
      const [entry = prompt, ...rest] = p.pendingDominoQueue ?? [];
      if (d["pass"]) return done({ ...state, optionContext: null, province: { ...p, pendingDominoQueue: rest } });
      const sub = d["homeworldSubstitution"] as Draft | undefined;
      const id = String(sub?.["homeworldPlanetId"] ?? d["targetId"]);
      const quota = (sub ? { populationId: String(sub["populationId"]) } : d["quotaSource"]) as DominoQuotaSource;
      if (!quota || !state.planets[id] || idsOf(entry["shiftedPlanetIds"]).includes(id)) return same;
      const families: Record<string, DominoTriggerFamily> = { 1: "diplomacy_or_coup_shift_gte_2",
        2: "rebellion_start_or_stop", 3: "insurgent_control_acquired" };
      const homes = rules?.catalog.populationHomeworlds ?? {};
      const quotaCounts = { ...(entry["colonyQuotasByPopulation"] as Record<string, number | "all">) };
      const system = Number(entry["systemTargetsRemaining"] ?? 0);
      if (quota === "system" ? system < 1 : !quotaCounts[quota.populationId]) return same;
      const cascade = evaluateDominoCascade({ family: families[String(entry["family"])] ?? entry["family"] as DominoTriggerFamily,
        sourcePlanetId: String(entry["sourcePlanetId"]), direction: role === "insurgent" ? "toward_insurgent" : "toward_hegemony",
        shiftMagnitude: 2 }, { selections: [{ planetId: id, quotaSource: quota }],
        populationHomeworlds: sub && quota !== "system" ? { ...homes, [quota.populationId]: [] } : homes,
        rebellionPropagationEligibility: !!state.variantFlags.rebellionPropagationEligibility,
        planets: (state.encounterSystems ?? []).flatMap(s => s.planets.flatMap(t => {
          const w = state.planets[t.id];
          return w ? [{ planetId: w.id, systemId: s.id, loyalty: w.loyalty as LoyaltyLevel,
            controlState: normalizePlanetControlState(w.controlState), isProvincialCapital: !!w.isProvincialCapital,
            isCentralSeat: !!w.isCentralGovernmentSeat, starFaringPopulations: t.starFaringPopulations ?? [] }] : [];
        })) });
      const shift = cascade.shifts[0];
      if (!shift) return same;
      if (quota !== "system") {
        const remaining = quotaCounts[quota.populationId];
        if (typeof remaining === "number") quotaCounts[quota.populationId] = remaining - (sub ? 2 : 1);
      }
      const updated = { ...entry, shiftedPlanetIds: [...idsOf(entry["shiftedPlanetIds"]),id],
        systemTargetsRemaining: system - Number(quota === "system"), colonyQuotasByPopulation: quotaCounts };
      const candidates = idsOf(prompt["eligibleTargetIds"]).filter(k => k !== id);
      const more = candidates.length && (updated.systemTargetsRemaining || Object.values(quotaCounts).some(Boolean));
      const queue = [...(more ? [updated] : []), ...rest, ...cascade.delayedSecondaryTriggers.map(t => ({ ...t }))];
      return done({ ...state, planets: { ...state.planets, [id]: { ...state.planets[id]!, loyalty: shift.afterLoyalty } },
        province: { ...p, pendingDominoQueue: queue }, optionContext: more ? { ...prompt, ...updated,
          eligibleTargetIds: candidates } : null }, more ? "missions.chooseTarget" : null);
    }
    case "ops.prisoners":
    case "custody.assignGuard": {
      const mandatory = action.type === "custody.assignGuard";
      const assignments = mandatory ? [d] : d["assignments"];
      if (!Array.isArray(assignments)) return same;
      const offered = state.prisonerContext?.["prisonerIds"];
      const changes = new Map<string,string>();
      for (const a of assignments) {
        if (!a || changes.has(a.prisonerId) || (Array.isArray(offered) && !offered.includes(a.prisonerId)) ||
            (mandatory && state.prisonerContext?.["prisonerId"] !== a.prisonerId) ||
            !guardOptions(state, a.prisonerId, role).includes(a.guardId)) return same;
        changes.set(a.prisonerId, a.guardId);
      }
      const updated = updateOperators(state, op => changes.has(op.id) ? { ...op, guardedById: changes.get(op.id)! } : op);
      const next = done({ ...updated, prisonerContext: null }, mandatory ? null : "ops.move");
      if (!mandatory) return next;
      const stabilized = reconcileCustody(next.state, events);
      return p.missionSelectionContinuation?.stage === "resolving" && !state.missionDraw
        ? resumeProvinceMissions(stabilized, chance, events) : { ...next, state: stabilized };
    }
    case "province.upgradePdb": {
      const mode = d["action"];
      const cost = mode === "raise_level" ? 3 : mode === "place_up" ? 1 : 0;
      if (!planet || fp[role] < cost || (p.pdbUpgradesThisTurn?.[planetId] ?? 0) + cost > 4) return same;
      const level = planet.pdbLevel + (mode === "raise_level" ? 1 : mode === "reduce_level" ? -1 : 0);
      if (level < 0 || level > 2) return same;
      const planets = { ...state.planets, [planetId]: { ...planet, pdbLevel: level,
        pdbStatus: mode === "place_up" ? "up" : planet.pdbStatus } };
      return done({ ...state, economy: debit(cost), province: { ...p, pdbUpgradesThisTurn: {
        ...p.pdbUpgradesThisTurn, [planetId]: (p.pdbUpgradesThisTurn?.[planetId] ?? 0) + cost } },
        planets: recomputePlanetsControl(state, planets, state.environs, state.units, [planetId]) });
    }
    case "province.purchaseUnits":
    case "province.summonSovereign": {
      const local = action.type === "province.summonSovereign";
      const purchases = d["purchases"];
      const source = d["source"];
      if (!Array.isArray(purchases) || (!local && source !== "setup_fp" && source !== "turn_fp" && source !== "off_map_fp")) return same;
      const pool = { ...p.unitPoolRemaining }, units = { ...state.units }, ids: string[] = [];
      const caps = rules?.catalog.specialPurchaseCapsByRole?.[role];
      const used = { ...p.purchasedCaps?.[role] };
      let cost = 0;
      let rank = Object.values(units).reduce((n,u) => Math.max(n,u.creationOrdinal ?? u.creationRank ?? 0),0);
      for (const line of purchases) {
        const base = state.unitTemplates?.find(t => t.id === line.unitTemplateId);
        if (!base || !Number.isSafeInteger(line.count) || line.count < 1 || line.count > (pool[base.id] ?? 0)) return same;
        const t = resolveEffectiveUnitTemplate(base, "province");
        if (!local && !canPurchaseProvinceTemplateCount({ template: t, role, source: source as "setup_fp" | "turn_fp" | "off_map_fp",
          count: line.count, poolRemaining: pool[t.id]!, balance: fp[role] - cost, purchasedCaps: used, ...(caps && { caps }) })) return same;
        const affinity = line.environType ?? t.purchasableEnvironTypes?.[0] ?? t.environAffinity;
        if (affinity && !templateSupportsEnvironType(t, affinity)) return same;
        cost += line.count * t.forcePointCost;
        pool[t.id] = pool[t.id]! - line.count;
        if (t.unitClass === "elite" || t.unitClass === "specialist_ambush") used[t.unitClass] = (used[t.unitClass] ?? 0) + line.count;
        if (t.atrocityCapabilities?.length) used["atrocity"] = (used["atrocity"] ?? 0) + line.count;
        for (let i = 0; i < line.count; i++) {
          const id = "purchase_" + state.obsSeq + "_" + ids.length;
          ids.push(id);
          units[id] = { id, templateId: t.id, role, status: "off_map_reserve", environId: "", creationOrdinal: ++rank,
            mobile: t.mobile, revealed: !t.hiddenStrength, environCombat: t.environCombat, spaceCombat: t.spaceCombat,
            ...(t.unitClass && { unitClass: t.unitClass }), ...(affinity && { environAffinity: affinity }) };
        }
      }
      const next: S = { ...state, units, economy: local ? state.economy : debit(cost),
        province: { ...p, unitPoolRemaining: pool, purchasedCaps: { ...p.purchasedCaps, [role]: used },
          ...(local && { sovereigns: p.sovereigns.map(s => s.sovereignId === d["sovereignId"]
            ? { ...s, activated: true, activeRole: role } : s) }) } };
      if (local) return done(moveProvinceStack(next, ids, [], { kind: "environ", environId: d["environId"] }));
      return done({ ...next, reorganizationContext: { unitIds: ids } }, ids.length ? "province.deployReinforcements" : null);
    }
    case "province.deployReinforcements": {
      const placements = d["placements"];
      if (!Array.isArray(placements)) return same;
      let next = state;
      for (const line of placements) {
        const ids = idsOf(line.unitIds);
        if (ids.some(id => next.units[id]?.role !== role)) return same;
        if (line.destination?.kind === "off_map_entry") continue;
        next = moveProvinceStack(next, ids, [], line.destination);
      }
      const orders = d["personalEntryOrders"];
      if (Array.isArray(orders)) next = { ...next, province: { ...next.province,
        pendingOffMapEntryByRole: { ...p.pendingOffMapEntryByRole, [role]: { ...p.pendingOffMapEntryByRole?.[role],
          committedPersonalEntryOrders: orders } } } };
      return done({ ...next, reorganizationContext: null });
    }
    case "space.loadTransport":
    case "space.unloadTransport": {
      const carrier = state.units[String(d["carrierUnitId"])], ground = state.units[String(d["groundUnitId"])];
      const area = carrier && state.environs[carrier.environId];
      const load = action.type === "space.loadTransport";
      if (!carrier || !ground || !area || carrier.role !== role || ground.role !== role ||
          (load ? !area.unitIds.includes(ground.id) : !carrier.loadedGroundUnitIds?.includes(ground.id))) return same;
      const units = { ...state.units, [carrier.id]: { ...carrier, loadedGroundUnitIds: load ?
        [...(carrier.loadedGroundUnitIds ?? []), ground.id] : carrier.loadedGroundUnitIds!.filter(i => i !== ground.id) },
        [ground.id]: { ...ground, carrierUnitId: load ? carrier.id : null, status: load ? "loaded_cargo" : "on_map" } };
      const environs = { ...state.environs, [area.id]: { ...area, unitIds: load ? area.unitIds.filter(i => i !== ground.id)
        : [...area.unitIds, ground.id] } };
      return done({ ...state, units, environs, planets: recomputePlanetsControl(state, state.planets, environs, units, [area.planetId]) });
    }
    case "space.transferCharacters": {
      const dest = d["destination"] as Draft;
      const target = dest?.["kind"] === "military_unit" ? String(dest["unitId"]) : null;
      const next = updateOperators(state, op => op.id !== d["operativeId"] ? op : { ...op,
        currentMilitaryUnitId: target, lane: target ? "military_stack" : "mission_stack" });
      return done({ ...next, province: { ...next.province, sovereigns: p.sovereigns.map(s =>
        s.sovereignId === d["operativeId"] ? { ...s, attachedMilitaryUnitId: target } : s) } });
    }
    case "ops.move":
      if (!d["destination"]) return undefined;
      // Personal transports use the same nested destination as military movers.
    case "space.hyperjump":
    case "space.recoverDrift":
    case "space.move":
    case "landing.surfaceMove":
    case "landing.blockadeSelect": {
      const landing = action.type.startsWith("landing.");
      const mover = (d["mover"] ?? d) as Draft;
      let ids = idsOf(mover["unitIds"] ?? d["landingUnitIds"] ?? d["landingPriorityOrder"]);
      const actors = idsOf(mover["escortOperativeIds"] ?? mover["passengerIds"] ?? mover["operativeIds"] ?? d["accompanyingOperativeIds"] ?? ctx["accompanyingOperativeIds"]);
      const pilot = mover["pilotId"];
      if (typeof pilot === "string") actors.push(pilot);
      if (ids.some(id => state.units[id]?.role !== role)) return same;
      let destination = landing ? { kind: "environ", environId: d["targetEnvironId"] ?? ctx["targetEnvironId"] } :
        d["destination"] as Draft;
      if (!destination) return same;
      let loss = 0;
      let eligible = ids;
      if (landing && (action.type === "landing.blockadeSelect" || (d["origin"] as Draft)?.["kind"] === "orbit")) {
        const blockers = fleet(oppositeRole(role)).filter(u => u.orbitalStackKind !== "interception" && u.unitClass !== "specialist_ambush").length;
        if (blockers && ids.length > 1 && action.type === "landing.surfaceMove")
          return done({ ...state, reactionContext: { ...d, blockers } }, "landing.blockadeSelect");
        ids = ids.slice(0, Math.max(0, ids.length - Number(ctx["blockers"] ?? blockers)));
        if (!ids.length) actors.length = 0;
      }
      if (action.type === "space.hyperjump" || action.type === "space.recoverDrift") {
        // id-sort-ok: Each unit or pilot belongs to exactly one drift stack.
        const previous = p.driftStacks.find(b => b.military.some(m => m.kind === "revealed_unit" && ids.includes(m.unitId)) ||
          b.operatives.some(o => o.id === pilot));
        if (previous) actors.push(...previous.operatives.map(o => o.id));
        const systems = state.encounterSystems ?? [];
        const from = String(d["fromSystemId"] ?? previous?.systemId);
        const to = String(d["toSystemId"] ?? d["targetSystemId"]);
        const entry = systems.flatMap(s => s.offMapEntryRoutes ?? []).find(r => r.routeId === mover["entryRouteId"]);
        const route = [entry?.entrySystemId ?? from, ...idsOf(d["waypointSystemIds"]), to];
        let difficulty = BigInt(entry?.entryJumpDistance ?? 0) + BigInt(entry?.entryHazardModifier ?? 0);
        for (let i = 1; i < route.length; i++) {
          const leg = findShortestSpaceRoute(systems, route[i-1]!, route[i]!);
          if (!leg.reachable) return same;
          difficulty += leg.exactDifficulty;
        }
        const ships = ids.map(id => {
          const u = state.units[id]!;
          const base = state.unitTemplates?.find(t => t.id === u.templateId);
          const tpl = base && resolveEffectiveUnitTemplate(base, "province");
          return { ...u, spaceCombat: u.spaceCombat ?? tpl?.spaceCombat ?? 0,
            ...(tpl?.navigationRating !== undefined && { navigationRating: tpl.navigationRating }) };
        });
        const profile = ships.length ? computeMilitaryHyperjumpProfile(ships,
          actors.some(id => character(id)?.spaceLeadership), !!mover["useConcealedNav2"]) : null;
        const nav = profile?.effectiveNavigation ?? BigInt((state.pilotNavigationById[String(pilot)] ?? 0) +
          (state.transports?.find(t => t.id === mover["transportId"])?.hyperjumpNavBonus ?? 0));
        if (previous?.driftState === "deep_drift") difficulty = 2n;
        if (previous?.driftState === "minor_drift" && previous.systemId === to) difficulty = -1n;
        const { cell } = resolveHyperjumpRoll(difficulty, nav, difficulty < nav ? undefined : roll("jump"));
        events.push({ kind: "space.hyperjump", data: { cell, unitIds: ids } });
        if (cell !== "-") destination = { kind: "drift", systemId: to, deep: cell.startsWith("2") };
        if (profile) {
          eligible = profile.eligibleLossUnits.map(u => u.id);
          loss = cell === "2E" ? profile.lossE : cell.endsWith("D") ? 1 : 0;
        } else if (cell.endsWith("D") || cell === "2E") {
          state = updateOperators(state, op => op.id === pilot ? { ...op, transportDamaged: true,
            ...(cell === "2E" && { transportId: null }) } : op);
        }
      }
      state = activateDeclarations(state, idsOf(mover["declaredItemIds"]), "on_detection_check", chance, events).state;
      const moved = moveProvinceStack(state, ids, actors, destination);
      return done({ ...moved, reactionContext: null, movedUnitIds: [...(state.movedUnitIds ?? []), ...ids],
        movedOperativeIds: [...new Set([...(state.movedOperativeIds ?? []), ...actors])],
        ...(mover["useConcealedNav2"] !== undefined && { province: { ...moved.province,
          concealedNav2DeclaredThisSegment: !!mover["useConcealedNav2"] } }),
        ...(loss && { lossContext: { source: "hyperjump", eligibleUnitIds: eligible, lossCeiling: loss, maxFeasibleRemoval: loss } }) },
        loss ? "space.allocateLosses" : null);
    }
    case "space.interceptEntryExit":
    case "space.interceptStationary":
    case "space.reorganizeOrbit": {
      const regroup = action.type === "space.reorganizeOrbit";
      const ids = regroup ? fleet(role).map(u => u.id) : idsOf(d["interceptorUnitIds"]);
      const units = { ...state.units };
      for (const id of ids) {
        if (units[id]?.role !== role) return same;
        units[id] = { ...units[id]!, orbitalStackKind: regroup ? "unintercepted" : "interception" };
      }
      return done({ ...state, units, province: { ...p, interceptionConsumedUnitIdsThisTurn:
        [...new Set([...(p.interceptionConsumedUnitIdsThisTurn ?? []), ...(regroup ? [] : ids)])],
        orbits: orbit ? { ...p.orbits, [planetId]: { ...orbit, interceptionStack: regroup ? null :
          { role, unitCount: ids.length, battleResolved: false } } } : p.orbits },
        reactionContext: regroup ? null : { planetId, targetKind: "interception" } },
        regroup ? null : "space.declareBattle", state.activeTurnRole);
    }
    case "space.declareBattle": {
      const base = d["targetKind"] === "pdb";
      const enemy = oppositeRole(role);
      const posture = base ? fleet(enemy).some(u => u.unitClass !== "specialist_ambush") :
        planet?.actualController === enemy && planet.pdbStatus === "up" && planet.pdbLevel > 0;
      const battle = { ...d, battleId: "battle_" + state.obsSeq, attackerRole: role, domain: "space",
        mode: base ? "fleet_aid_for_pdb" : "pdb_aid_for_fleet" };
      return done({ ...state, leaderContext: battle, reactionContext: null, province: { ...p,
        ...(base && { attackedPdbUnitIdsThisTurn: [...(p.attackedPdbUnitIdsThisTurn ?? []), ...fleet(role).map(u => u.id)] }),
        ...(d["targetKind"] === "open_fleet" && { openFleetBattleFoughtPlanetIds:
          [...(p.openFleetBattleFoughtPlanetIds ?? []), planetId] }) } },
        posture ? "space.combatPosture" : "space.nameLeader", posture ? enemy : role);
    }
    case "space.nameLeader": {
      const attacker = ctx["attackerRole"] ?? state.activeTurnRole;
      const attacking = role === attacker;
      const id = d["leaderId"];
      const strength = character(id)?.spaceLeadership ??
        state.sovereignDefs?.find(s => s.id === id)?.spaceLeadership ?? 0;
      state = activateDeclarations(state, idsOf(d["declaredItemIds"]), "on_military_combat", chance, events).state;
      if (role === state.activeTurnRole && id) state = updateOperators(state, op => op.id === id ? { ...op, actedThisTurn: true } : op);
      const leaderContext = { ...ctx, [attacking ? "attackerLeadership" : "defenderLeadership"]: strength };
      if (attacking) return done({ ...state, leaderContext }, "space.nameLeader", oppositeRole(role));
      const next: S = { ...state, leaderContext, activeDecisionOwnerRole: state.activeTurnRole };
      if (ctx["targetKind"] === "pdb" || fleet(state.activeTurnRole).some(u =>
        u.unitClass !== "specialist_ambush" && (u.spaceCombat ?? 0) < 3))
        return provinceAction(next, { type: "landing.determinedAssault", data: { declare: false } }, chance, rules);
      return done(next, "landing.determinedAssault", state.activeTurnRole);
    }
    case "space.combatPosture":
      return done({ ...state, leaderContext: { ...ctx, ...d } }, "space.nameLeader", state.activeTurnRole);
    case "landing.determinedAssault":
    case "space.rakeFire": {
      const rake = action.type === "space.rakeFire";
      if (rake && !d["fire"]) return done(state);
      const attacker = state.activeTurnRole, defender = oppositeRole(attacker);
      const ground = !!ctx["environId"];
      const pdb = ctx["targetKind"] === "pdb";
      const side = (r: Role) => (ground ? Object.values(state.units).filter(u => u.role === r && u.environId === ctx["environId"])
        : fleet(r)).filter(u => u.unitClass !== "specialist_ambush");
      const a = side(attacker);
      const ordinary = side(defender);
      const b = pdb ? ordinary.filter(u => idsOf(ctx["aidingUnitIds"]).includes(u.id)) :
        ordinary.length || ground ? ordinary : fleet(defender);
      const power = (u: RulesUnitState) => ground ? u.environCombat : u.spaceCombat ?? 0;
      const total = (us: RulesUnitState[]) => us.reduce((sum,u) => sum + BigInt(power(u)),0n);
      const base = lookupPdbSpaceProfile((planet?.pdbLevel ?? 0) as PdbLevel, planet?.pdbStatus === "up" ? "up" : "down", true);
      const attack = total(a), defense = total(b) + (pdb ? BigInt(base.defense) : 0n);
      if (d["declare"] && (pdb || a.some(u => power(u) < 3))) return same;
      if (rake && base.rakingColumn === null) return done(state);
      const shift = BigInt(Number(ctx["attackerLeadership"] ?? 0) - Number(ctx["defenderLeadership"] ?? 0) +
        (ctx["usePdbAid"] ? base.aidShift : pdb ? base.defenseShift : 0) - (d["declare"] ? 2 : 0));
      const col = rake ? base.rakingColumn! : clampMilitaryColumnBigInt(BigInt(computeUnshiftedMilitaryColumnIndexBigInt(attack, defense)) + shift);
      const cell = lookupMilitaryCrtCell(col, roll("battle"), state.tableOverrides, "province_strict");
      const defenseCell = rake ? cell : lookupMilitaryCrtCell(col, roll("defense"), state.tableOverrides, "province_strict");
      const scale = rake ? 1 : provinceLossMultiplier(attack + defense, state.variantFlags.largeBattleCasualtyScaling, !!d["declare"]);
      const pending: { role: Role; context: Draft }[] = [];
      const queue = (r: Role, ships: RulesUnitState[], ceiling: number) => {
        const max = computeMaxFeasibleLossRemoval(ships.map(power),ceiling);
        if (max || !rake) pending.push({ role: r, context: { planetId, source: rake ? "raking_fire" : "space_battle",
          battleId: ctx["battleId"], eligibleUnitIds: ships.map(u => u.id), lossCeiling: ceiling, maxFeasibleRemoval: max, ground } });
      };
      queue(attacker, a, scale * (rake ? cell.defenderLoss : defenseCell.attackerLoss));
      if (!rake) queue(defender,pdb ? [] : b,pdb ? 0 : scale * cell.defenderLoss);
      if (pdb && planet) {
        const damage = resolvePdbSpaceDamage(planet.pdbLevel as PdbLevel, planet.pdbStatus === "up" ? "up" : "down",
          scale * cell.defenderLoss, "immediate_down");
        state = { ...state, planets: { ...state.planets, [planetId]: { ...planet,
          pdbLevel: damage.nextLevel, pdbStatus: damage.nextStatus } } };
      }
      const first = pending.shift();
      return done({ ...state, leaderContext: null, reactionContext: null, lossContext: first?.context ?? null,
        pendingCombatLosses: first ? { selected: [], remaining: pending } : null,
        province: p }, first ? "space.allocateLosses" : null, first?.role);
    }
    case "space.allocateLosses": {
      const ids = idsOf(d["selectedUnitIds"]);
      const eligible = idsOf(state.lossContext?.["eligibleUnitIds"]);
      if (new Set(ids).size !== ids.length || ids.some(id => !eligible.includes(id))) return same;
      const removed = ids.reduce((n,id) => n + (state.lossContext?.["source"] === "hyperjump" ? 1 :
        state.lossContext?.["ground"] ? state.units[id]!.environCombat : state.units[id]!.spaceCombat ?? 0),0);
      if (removed !== state.lossContext?.["maxFeasibleRemoval"]) return same;
      const selected = [...(state.pendingCombatLosses?.selected ?? []), ...ids];
      const [first,...remaining] = state.pendingCombatLosses?.remaining ?? [];
      if (first) return done({ ...state, pendingCombatLosses: { selected, remaining }, lossContext: first.context },
        "space.allocateLosses", first.role);
      const next = moveProvinceStack(state, selected, [], { kind: "eliminated" });
      const pool = { ...p.unitPoolRemaining };
      const counts = { insurgent: { ...p.publicEliminatedUnitCountsByTemplate?.insurgent },
        hegemony: { ...p.publicEliminatedUnitCountsByTemplate?.hegemony } };
      for (const id of selected.flatMap(id => [id,...(state.units[id]?.loadedGroundUnitIds ?? [])])) {
        const u = state.units[id]!;
        pool[u.templateId] = (pool[u.templateId] ?? 0) + 1;
        counts[u.role][u.templateId] = (counts[u.role][u.templateId] ?? 0) + 1;
      }
      const box = next.province!.orbits[planetId];
      const orbits = box?.interceptionStack ? { ...next.province!.orbits, [planetId]: { ...box,
        interceptionStack: { ...box.interceptionStack, battleResolved: true } } } : next.province!.orbits;
      const settled = done({ ...next, province: { ...next.province, unitPoolRemaining: pool, orbits,
        publicEliminatedUnitCountsByTemplate: counts }, lossContext: null, pendingCombatLosses: null }, null, state.activeTurnRole);
      return { ...settled, state: reconcileCustody(settled.state, events) };
    }
    case "space.fleetDetachAttack": {
      const pilot = orbit?.operatives.find(o => o.transportId === d["targetTransportId"]);
      if (!pilot) return same;
      const ship = state.transports?.find(t => t.id === pilot.transportId);
      const strength = Number(ctx["detachmentStrength"] ?? Math.max(0,...fleet(oppositeRole(pilot.role)).map(u => u.spaceCombat ?? 0)));
      const offense = state.variantFlags.shipOffenseInDefensiveEncounters && !pilot.transportDamaged &&
        (state.pilotNavigationById[pilot.id] ?? 0) >= 1 ? ship?.offense ?? 0 : 0;
      const effective = roll("detach") + strength - (ship?.shields ?? 0) - offense -
        Number(!!(d["attemptBreakOff"] ?? d["withdrawRequested"]));
      const destroyed = effective >= 6 || (effective >= 4 && pilot.transportDamaged);
      if (effective < 4) return done(state);
      return done(updateOperators(state, op => op.id === pilot.id ? { ...op, transportDamaged: !destroyed,
        transportId: destroyed ? null : op.transportId } : op));
    }
    case "province.repairPossession": {
      const who = (d["repairer"] as Draft)?.["operativeId"];
      const item = String(d["itemId"]);
      const stats = state.operativeStatsById?.[String(who)];
      const automatic = !!character(who)?.autoRepairAllStacked;
      const preview = previewRepairCheck({ itemKind: d["itemKind"] === "transport" ? "transport" : "possession",
        autoRepairAllStacked: automatic, damaged: true, nonRepairable: !!state.possessions?.find(t => t.id === item)?.nonRepairable,
        repairerNavigation: stats?.navigation ?? 0, repairerIntelligence: stats?.intelligence ?? 0, repairerIsElite: false,
        itemAlreadyAttemptedThisPhase: p.repairedPossessionIdsThisTurn?.includes(item) ?? false });
      if (preview.kind !== "exact" || !preview.value.eligible) return same;
      const success = automatic || roll("repair") <= preview.value.targetNumber;
      const items = new Set([item, ...(automatic ? idsOf(d["declaredItemIds"]) : [])]);
      const next = success ? updateOperators(state, op => op.transportId === item ? { ...op, transportDamaged: false } : op) : state;
      return done({ ...next, province: { ...next.province, repairedPossessionIdsThisTurn:
        [...(p.repairedPossessionIdsThisTurn ?? []), ...items], inoperativePossessionIds:
          (p.inoperativePossessionIds ?? []).filter(id => !success || !items.has(id)) } });
    }
    case "province.orbitalRescue": {
      const prisoner = orbit?.operatives.find(o => o.role === role && o.lane === "prisoner");
      if (!prisoner) return same;
      const pilot = orbit?.operatives.find(o => o.id === d["pilotId"] && o.transportId === d["transportId"]);
      const ship = state.transports?.find(t => t.id === d["transportId"]);
      const nav = state.pilotNavigationById[String(d["pilotId"])] ?? 0;
      if (!ship || !pilot || pilot.transportDamaged || nav < 2) return same;
      const count = computeTransportEvasion(ship.maneuver, nav, ship.ignorePilotNavCap) + (ship.offense ?? 0);
      const draw = [...(state.deck?.drawPile ?? [])], discard = [...(state.deck?.outsideDrawPile ?? [])];
      let matched = false;
      for (let i = 0; i < count && draw.length; i++) {
        const index = state.deck?.shuffled && draw.length > 1 ? chance.resolve(makeDieRollNode("rescue_" + i,draw.length)) - 1 : 0;
        const card = draw.splice(index,1)[0]!;
        discard.push(card);
        matched = matched || Object.values(state.actionCardLettersById?.[card] ?? {}).some(letters => letters.includes("J"));
      }
      const mishap = matched ? 0 : roll("rescue_mishap");
      const members = [pilot.id, ...idsOf(d["passengerIds"])];
      events.push({ kind: "mission.orbital_rescue", data: { planetId, matched, mishapDie: mishap || null } });
      const next = updateOperators(state, op => {
        if (op === prisoner && matched) return { ...op, lane: "mission_stack", guardedById: null,
          transportId: state.tier === "province" ? null : ship.id,
          ...(state.tier === "province" && { environId: null, planetId }) };
        if (!members.includes(op.id)) return op;
        return { ...op, actedThisTurn: true, ...(op === pilot && mishap === 4 && { transportDamaged: true }),
          ...(mishap >= 5 && { transportId: null, lane: mishap === 5 ? "prisoner" : "eliminated",
            guardedById: mishap === 5 ? prisoner.guardedById : null }) };
      });
      return done({ ...next, deck: state.deck && { ...state.deck, drawPile: draw, outsideDrawPile: discard,
        discardPileCount: state.deck.discardPileCount + state.deck.drawPile.length - draw.length } });
    }
    case "hq.initiateRelocation": {
      if (d["relocate"] === false) return advancePhaseStep(state, chance, events);
      const hq = state.hq, pilot = String(d["pilotId"]), ship = String(d["transportId"]);
      const target = state.environs[String(d["destinationEnvironId"])];
      const cost = getHqRelocationCost("province");
      if (!target || !hq.locationPlanetId || hq.destroyed || hq.cooldownRemainingPlayerTurns ||
          hq.mode !== "relocatable_extension" || fp.insurgent < cost) return same;
      const owner = state.environs[hq.locationEnvironId!]?.operatives.find(o => o.id === pilot);
      const departureOutcome = courierEncounter(state,hq.locationPlanetId,pilot,ship,!!owner?.detected,
        !!d["attemptBreakOffOnDeparture"], chance);
      const departureDetected = departureOutcome !== "undetected";
      const seq = hq.nextFactSeq ?? p.nextFactSeq ?? hq.immutableFacts.length + 1;
      const facts = departureDetected ? [...hq.immutableFacts,createTransportSighting(seq,"departure",state.turn,
        p.clock.playerTurnOrdinal,hq.locationPlanetId)] : hq.immutableFacts;
      const sameSystem = state.encounterSystems?.some(s => s.planets.some(w => w.id === hq.locationPlanetId) &&
        s.planets.some(w => w.id === target.planetId));
      events.push({ kind: "hq.relocation_initiated", data: { departureDetected } });
      return done({ ...state, economy: debit(cost), hq: { ...hq, departureDetected, departureOutcome,
        immutableFacts: facts, nextFactSeq: seq + Number(departureDetected),
        cooldownRemainingPlayerTurns: getHqCooldownConfig("province",state.ruleset).normalCooldown,
        insurgentPrivateBalance: fp.insurgent - cost, inTransitDestinationEnvironId: target.id,
        inTransitDestinationPlanetId: target.planetId, inTransitCourierPilotId: pilot, inTransitCourierTransportId: ship,
        interruptedPendingCheckpoint: departureOutcome === "destroyed", attemptBreakOffOnArrival: !!d["attemptBreakOffOnArrival"],
        courierAlreadyDetected: !!sameSystem && (departureDetected || !!owner?.detected) } });
    }
    case "hq.sweep": {
      const env = state.environs[String(d["environId"])];
      const key = env?.id + "::" + d["mode"];
      if (!env || p.hqSearchGroupsUsedThisPhase?.includes(key)) return same;
      const military = d["mode"] === "military";
      const forces = env.unitIds.map(id => state.units[id]!).filter(u => u.role === "hegemony");
      const ordinary = forces.filter(u => u.unitClass !== "specialist_ambush");
      const searchers = idsOf(d["operativeIds"]);
      const activation = activateDeclarations(state, idsOf(d["declaredItemIds"]), "on_search_attempt", chance, events);
      state = activation.state;
      const bonus = activation.selectedModes.flatMap(m => m.mode.effects).reduce((sum,e) => sum +
        (e.kind === "modify_stat" && (e.stat === "search" || e.stat === "intelligence") ? e.delta : 0),0);
      const strength = military ? ordinary.length ? ordinary.reduce((n,u) => n + u.environCombat,0) : forces.length :
        searchers.reduce((n,id) => n + (state.operativeStatsById?.[id]?.intelligence ?? state.operativeIntelligenceById?.[id] ?? 0),0);
      const config = getHqCooldownConfig("province", state.ruleset);
      const publicSearchStrength = strength + bonus + (env.searchModifier ?? 0);
      const hidingValue = (env.hidingCapacity ?? 0) + config.concealmentModifier;
      const cell = lookupSearchCell(publicSearchStrength, hidingValue, state.tableOverrides);
      const die = cell.consumesRng ? roll("sweep") : undefined;
      const { found } = resolveSearchCheck(cell, die);
      const hq = state.hq, seq = hq.nextFactSeq ?? p.nextFactSeq ?? hq.immutableFacts.length + 1;
      const result = resolveHqSweepResult(seq,{ found, hqPresent: !hq.destroyed && hq.locationEnvironId === env.id,
        environId: env.id, planetId: env.planetId, publicSearchStrength, turn: state.turn, playerTurnOrdinal: p.clock.playerTurnOrdinal });
      events.push({ kind: "hq.swept", data: { environId: env.id, searchValue: publicSearchStrength,
        hidingValue, ...(die !== undefined ? { die } : {}), found: result.found } });
      if (military) events.push({ kind: "military.hq_sweep_strength_revealed", data: { environId: env.id, strength,
        units: forces.map(u => ({ unitId: u.id, templateId: u.templateId, environCombat: u.environCombat })) } });
      const destroyed = result.found && military && !env.unitIds.some(id => state.units[id]?.role === "insurgent");
      const operatives = applyMissionStackContagion(state.environs[env.id]!.operatives.map(op =>
        searchers.includes(op.id) ? { ...op, detected: true } : op), "hegemony");
      return done({ ...state, environs: { ...state.environs, [env.id]: { ...env, operatives } },
        province: { ...state.province, hqSearchGroupsUsedThisPhase: [...(p.hqSearchGroupsUsedThisPhase ?? []), key],
          searchersConsumedThisPhase: [...(p.searchersConsumedThisPhase ?? []), ...searchers] },
        hq: { ...hq, nextFactSeq: seq+1, immutableFacts: [...hq.immutableFacts, result.emittedFact],
          ...(result.found && { hqRevealed: true, interruptedPendingCheckpoint: !!hq.inTransitDestinationEnvironId }),
          ...(destroyed && { destroyed: true, locationEnvironId: null, locationPlanetId: null }) } });
    }
    default: return undefined;
  }
}

function stepCore<S extends RulesState>(
  state: S,
  action: ActionPayload,
  chance: ChanceSource,
): ForwardStepResult<S> {
  if (state.terminalOutcome !== null) {
    return {
      state,
      events: [],
      terminal: true,
      outcome: state.terminalOutcome,
    };
  }

  const data = action.data ?? {};
  const events: ForwardModelEvent[] = [];

  function finishMissionSearch(current: S, prior: ForwardModelEvent[]): ForwardStepResult<S> {
    const pending = current.pendingMissionSearch;
    const next = { ...current, ...clearDecisionMetadata(current), pendingMissionSearch: null, searchResponseContext: null } as S;
    if (pending?.remainingSearchTypes.length) {
      const env = current.environs[pending.environId];
      const group = env?.missionGroups.find(g => g.id === pending.targetGroupId && !g.aborted);
      if (group && env?.operatives.some(op => group.memberIds.includes(op.id) && op.lane === "mission_stack")) {
        return { state: { ...next, hasActiveDecision: true, activeDecisionKind: "search.declare",
          activeDecisionOwnerRole: current.activeTurnRole === "insurgent" ? "hegemony" : "insurgent",
          activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1, searchResponseContext: pending },
          events: prior, terminal: false, outcome: null };
      }
    }
    if (!next.pendingMissionCard) return { state: next, events: prior, terminal: false, outcome: null };
    const resumed = step(next, { type: "missions.drawOrStop", data: { decision: "resume" } }, chance);
    return { ...resumed, events: [...prior, ...resumed.events] };
  }

  function resumeEffects(state: S, envId: string, continuation: NonNullable<RulesState["pendingEffectChoice"]>,
    effects: NonNullable<RulesState["pendingEffectChoice"]>["remaining"], operativeTargets?: readonly string[]): ForwardStepResult<S> {
    const env = state.environs[envId];
    const target = env?.missionGroups.find(g => g.id === continuation.groupId);
    if (!env || !target) return { state, events, terminal: false, outcome: null };
    const cardId = state.pendingMissionCard ?? "";
    const resumed = applyMissionEffects<S>({ ...state, ...clearDecisionMetadata(state),
      pendingEffectChoice: null, optionContext: null, pendingMissionCard: null },
      env, target, effects, chance, events, step, cardId, undefined, operativeTargets);
    if (resumed.hasActiveDecision) return { state: { ...resumed, obsSeq: state.obsSeq + 1 },
      events, terminal: false, outcome: null };
    const result = step<S>({ ...resumed, pendingMissionCard: cardId || null },
      { type: "missions.drawOrStop", data: { environId: env.id, decision: cardId ? "letters" : "stop" } }, chance);
    return { ...result, events: [...events, ...result.events] };
  }

  switch (action.type) {
    case "hq.setupSelect": {
      const site = state.environs[String(data["environId"])];
      if (!site || site.isHqEligible === false || state.hq.mode === "disabled" ||
          state.hq.locationEnvironId !== null || state.hq.destroyed) {
        return { state, events, terminal: false, outcome: null };
      }
      const galactic = state.tier === "galactic";
      const hq = { ...state.hq, exists: true, locationEnvironId: site.id, locationPlanetId: site.planetId,
        hqRevealed: false, inTransitDestinationEnvironId: null, inTransitDestinationPlanetId: null,
        departureDetected: false };
      return { state: { ...state, ...clearDecisionMetadata(state), hq, obsSeq: state.obsSeq + 1,
        turn: 1, phase: galactic ? "setup_deploy_hegemony" : "reinforcements_and_fp",
        activeTurnRole: galactic ? "hegemony" : "insurgent", hasActiveDecision: galactic,
        activeDecisionOwnerRole: galactic ? "hegemony" : "insurgent",
        activeDecisionKind: galactic ? "galactic.setupDeploy" : null,
        activeDecisionOrdinal: galactic ? (state.activeDecisionOrdinal ?? 0) + 1 : null },
        events, terminal: false, outcome: null };
    }
    case "galactic.setupDeploy": {
      const role = state.activeDecisionOwnerRole ?? state.activeTurnRole;
      const finished = role === "insurgent";
      const units = { ...state.units };
      const environs = { ...state.environs };
      const pool = [...(state.setupPool ?? [])];
      const affected = new Set<PlanetId>();
      for (const p of Array.isArray(data["unitPlacements"]) ? data["unitPlacements"] : []) {
        const area = environs[p.environId];
        const template = state.unitTemplates?.find(t => t.id === p.unitTemplateId && t.role === role);
        const index = pool.findIndex(u => u.templateId === p.unitTemplateId);
        if (!area || !template || index < 0 || area.planetId !== p.planetId ||
            area.unitIds.filter(id => units[id]?.role === role).length >= (area.size ?? Infinity)) {
          return { state, events, terminal: false, outcome: null };
        }
        const id = pool.splice(index, 1)[0]!.id;
        units[id] = { id, role, templateId: template.id, environId: area.id, revealed: false,
          mobile: template.mobile, environCombat: template.environCombat };
        environs[area.id] = { ...area, unitIds: [...area.unitIds, id] };
        affected.add(area.planetId);
      }
      for (const p of Array.isArray(data["operativePlacements"]) ? data["operativePlacements"] : []) {
        const source = Object.values(environs).find(e => e.operatives.some(o => o.id === p.operativeId && o.role === role));
        const op = source?.operatives.find(o => o.id === p.operativeId);
        if (!source || !op || environs[p.environId]?.planetId !== p.planetId) return { state, events, terminal: false, outcome: null };
        environs[source.id] = { ...source, operatives: source.operatives.filter(o => o !== op) };
        const dest = environs[p.environId]!;
        environs[dest.id] = { ...dest, operatives: [...dest.operatives, { ...op, environId: dest.id, lane: "mission_stack" }] };
      }
      const nextRole = finished ? "hegemony" : "insurgent";
      return { state: { ...state, units, environs, setupPool: finished ? [] : pool,
        planets: recomputePlanetsControl(state, state.planets, environs, units, [...affected]),
        obsSeq: state.obsSeq + 1, phase: finished ? "galactic_event" : "setup_deploy_insurgent",
        activeTurnRole: nextRole, activeDecisionOwnerRole: nextRole, hasActiveDecision: !finished,
        activeDecisionKind: finished ? null : "galactic.setupDeploy",
        activeDecisionOrdinal: finished ? null : (state.activeDecisionOrdinal ?? 0) + 1 },
        events, terminal: false, outcome: null };
    }
    case "setup.placeForces":
    case "setup.assignPossessions": {
      const role = state.activeDecisionOwnerRole ?? state.activeTurnRole;
      const units = { ...state.units };
      const environs = { ...state.environs };
      const placing = action.type === "setup.placeForces";
      const pool = new Map((state.setupPool ?? []).map(u => [u.id, u.templateId]));
      if (placing) {
        const allowed = Object.keys(environs).filter(id =>
          state.planets[environs[id]!.planetId]?.actualController === role).sort();
        const preferred = data["operativeEnvironId"] ?? data["environId"];
        if (typeof preferred === "string" && allowed.includes(preferred)) {
          allowed.unshift(...allowed.splice(allowed.indexOf(preferred), 1));
        }
        const place = (id: string, eid: string) => {
          const tpl = state.unitTemplates?.find(t => t.id === pool.get(id) && t.role === role);
          const env = environs[eid];
          if (!tpl || !env || !allowed.includes(eid) || (tpl.environAffinity && tpl.environAffinity !== env.environType) ||
              env.unitIds.filter(uid => units[uid]?.role === role).length >= (env.size ?? Infinity)) return false;
          units[id] = { id, role, templateId: tpl.id, environId: eid, environCombat: tpl.environCombat,
            mobile: tpl.mobile, revealed: !tpl.hiddenStrength, ...(tpl.environAffinity && { environAffinity: tpl.environAffinity }) };
          environs[eid] = { ...env, unitIds: [...env.unitIds, id] };
          pool.delete(id);
          return true;
        };
        if (Array.isArray(data["unitPlacements"])) for (const p of data["unitPlacements"]) place(p.unitId, p.environId);
        for (const id of state.tier === "province" ? pool.keys() : [...pool.keys()].sort()) allowed.some(eid => place(id, eid));
        const dest = allowed[0];
        if (dest) {
          const moving = Object.values(environs).flatMap(e => e.operatives)
            .filter(op => op.role === role && op.lane === "mission_stack");
          for (const area of Object.values(environs)) {
            const operatives = area.operatives.filter(op => !moving.includes(op));
            if (area.id === dest) operatives.push(...moving.map(op => ({ ...op, environId: dest })));
            environs[area.id] = { ...area, operatives };
          }
        }
      }
      const items = state.rewardContext?.["possessionIds"];
      const operativeIds = Object.values(environs).flatMap(e => e.operatives.filter(o =>
        o.role === "insurgent" && o.lane === "mission_stack").map(o => o.id));
      if (!placing && Array.isArray(items)) {
        for (const [id, owner] of Object.entries(data["assignments"] ?? {})) {
          if (!items.includes(id) || typeof owner !== "string" || !operativeIds.includes(owner)) continue;
          const area = Object.values(environs).find(e => e.operatives.some(o => o.id === owner))!;
          environs[area.id] = grantPossession(area, owner, id);
        }
      }
      const kind = placing && role === "hegemony" ? "setup.placeForces" :
        placing && Array.isArray(items) && items.length && operativeIds.length ? "setup.assignPossessions" : null;
      if (!kind && state.tier === "province") return advancePhaseStep({ ...state, units, environs,
        setupPool: [], rewardContext: null, phase: "setup_characters_possessions" }, chance, events);
      return { state: { ...state, units, environs, setupPool: [], obsSeq: state.obsSeq + 1,
        activeTurnRole: "insurgent", phase: kind ? state.phase : "turn_start_heal",
        activeDecisionKind: kind, hasActiveDecision: !!kind, activeDecisionOwnerRole: "insurgent",
        activeDecisionOrdinal: kind ? (state.activeDecisionOrdinal ?? 0) + 1 : null,
        rewardContext: kind === "setup.assignPossessions" ? { possessionIds: items, operativeIds } : null },
        events, terminal: false, outcome: null };
    }
    case "base.detect": {
      const crossing = state.transit;
      const check = crossing?.detection;
      const dst = crossing && state.environs[crossing.destinationEnvironId];
      const planet = crossing && state.planets[crossing.planetId];
      if (!crossing || !check || !dst || !planet) return { state, events, terminal: false, outcome: null };
      const { pilotId, transportId, leg } = check;
      const mover = state.activeTurnRole;
      const detector = mover === "insurgent" ? "hegemony" : "insurgent";
      const ship = state.transportStatsById[transportId];
      let passengers = crossing.passengers;
      let damaged = check.damaged;
      let destroyed = false;
      if (data["attempt"] === false) {
        if (leg === "departure") passengers = passengers.map(op => ({ ...op, detected: false }));
        events.push({ kind: "detection.declined", data: { planetId: planet.id, leg, transportId } });
      } else {
        const profile = buildDetectionProfile({
          maneuver: ship?.maneuver ?? 2, pilotNavigation: state.pilotNavigationById[pilotId] ?? 1,
          ignorePilotNavCap: ship?.ignorePilotNavCap ?? false, baseLevel: planet.pdbLevel as PdbLevel,
          effectivePdbDelta: check.effectivePdbDelta ?? 0, alreadyDetected: passengers.some(op => op.detected), config: state.ruleset ?? DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
        });
        const die = profile.consumesRng ? chance.resolve(makeDieRollNode("detect_" + leg + "_" + planet.id, 6)) : 1;
        const { outcome } = resolveDetectionRoll(profile, die, state.tableOverrides);
        destroyed = outcome === "E" || (outcome === "Dd" && damaged);
        damaged ||= outcome === "Dd";
        passengers = passengers.map(op => ({ ...op, detected: outcome !== "U" }));
        events.push({ kind: "detection.resolved", data: { leg, planetId: planet.id, die,
          columnKey: profile.finalColumnKey, outcome: destroyed ? "E" : outcome } });
      }
      const next: S = { ...state, obsSeq: state.obsSeq + 1, hasActiveDecision: true,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 };
      const arrival = state.planets[dst.planetId];
      if (!destroyed && leg === "departure" && arrival?.actualController === detector && arrival.pdbStatus === "up") {
        return { state: { ...next, activeDecisionKind: "base.detect", activeDecisionOwnerRole: detector,
          transit: { ...crossing, planetId: dst.planetId, passengers, detection: { ...check, leg: "arrival", damaged } } },
          events, terminal: false, outcome: null };
      }
      const landed = passengers.map(op => ({ ...op, environId: dst.id, lane: "mission_stack" as const,
        actedThisTurn: op.id === pilotId || op.actedThisTurn,
        ...((damaged || op.transportDamaged) && op.transportId === transportId ? { transportId: null, transportDamaged: false } : {}) }));
      const eliminated = { ...(state.eliminatedOperativesByRole ?? { insurgent: 0, hegemony: 0 }) };
      if (destroyed) eliminated[mover] += passengers.length;
      const ids = passengers.map(op => op.id);
      events.push({ kind: "operative.moved", data: { operativeIds: ids, toEnvironId: dst.id,
        mode: "transport", eliminatedInTransit: destroyed } });
      return { state: { ...next, transit: null, activeDecisionKind: "ops.move", activeDecisionOwnerRole: mover,
        movedOperativeIds: [...new Set([...(state.movedOperativeIds ?? []), ...ids])],
        ...(destroyed ? { eliminatedOperativesByRole: eliminated,
          unavailablePossessionIds: [...(state.unavailablePossessionIds ?? []), ...passengers.flatMap(o => o.ownedPossessionIds ?? [])],
          transports: state.transports?.filter(t => t.id !== transportId) ?? [] } :
          { environs: { ...state.environs, [dst.id]: { ...dst,
            operatives: applyMissionStackContagion([...dst.operatives, ...landed], mover) } } }) },
        events, terminal: false, outcome: null };
    }
    case "base.fire":
    case "loss.allocateTransit": {
      const crossing = state.transit;
      if (!crossing && action.type === "loss.allocateTransit") {
        return step(state, { type: "loss.allocate", data }, chance);
      }
      const dst = crossing && state.environs[crossing.destinationEnvironId];
      const planet = crossing && state.planets[crossing.planetId];
      if (!crossing || !dst || !planet) return { state, events, terminal: false, outcome: null };
      const role = state.activeTurnRole;
      const enemy = role === "insurgent" ? "hegemony" : "insurgent";
      const next: S = { ...state, ...clearDecisionMetadata(state), lossContext: null, obsSeq: state.obsSeq + 1 };
      let planets = state.planets;
      let survivors = crossing.units;
      if (action.type === "loss.allocateTransit") {
        const removed = new Set(Array.isArray(data["unitIds"]) ? data["unitIds"] : []);
        for (const u of survivors) if (removed.has(u.id)) {
          events.push({ kind: "unit.eliminated_in_transit", data: { unitId: u.id, planetId: planet.id } });
        }
        survivors = survivors.filter(u => !removed.has(u.id));
        events.push({ kind: "losses.allocated", data: { kind: action.type, removedUnitIds: [...removed] } });
      } else if (data["fire"] && (planet.pdbLevel === 1 || planet.pdbLevel === 2)) {
        const die = chance.resolve(makeDieRollNode("base_fire_" + planet.id, 6));
        const result = resolveDefenseFireRoll(planet.pdbLevel, die, state.tableOverrides);
        planets = recomputePlanetsControl(state, { ...planets, [planet.id]: { ...planet,
          pdbLevel: result.resultingBaseLevel, pdbStatus: result.resultingBaseStatus } },
          state.environs, state.units, [planet.id]);
        events.push({ kind: "defense_fire.resolved", data: { planetId: planet.id, die, ...result } });
        const victims = selectWholeUnitCasualties(survivors, result.movingUnitLosses);
        if (victims.length) {
          const strengths = Object.fromEntries(survivors.map(u => [u.id, u.environCombat]));
          return { state: { ...next, planets, hasActiveDecision: true, activeDecisionKind: "loss.allocateTransit",
            activeDecisionOwnerRole: role, activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
            lossContext: { context: "defense_fire", environId: dst.id, eligibleUnitIds: survivors.map(u => u.id),
              eligibleUnitStrengths: strengths, lossCeiling: result.movingUnitLosses,
              maxFeasibleRemoval: victims.reduce((n, id) => n + strengths[id]!, 0) } },
            events, terminal: false, outcome: null };
        }
      } else events.push({ kind: "defense_fire.declined", data: { planetId: planet.id } });
      const arrival = planets[dst.planetId];
      if (survivors.length && planet.id !== dst.planetId && arrival?.actualController === enemy &&
          arrival.pdbStatus === "up" && (arrival.pdbLevel === 1 || arrival.pdbLevel === 2)) {
        return { state: { ...next, planets, hasActiveDecision: true, activeDecisionKind: "base.fire",
          activeDecisionOwnerRole: enemy, activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          movedUnitIds: [...(state.movedUnitIds ?? []), ...crossing.units.filter(u => !survivors.includes(u)).map(u => u.id)],
          transit: { ...crossing, units: survivors, planetId: dst.planetId } }, events, terminal: false, outcome: null };
      }
      const units = { ...state.units };
      for (const u of survivors) units[u.id] = { ...u, environId: dst.id };
      const passengers = crossing.passengers.map(op => ({ ...op, environId: dst.id,
        lane: survivors.length ? "military_stack" as const : "mission_stack" as const,
        detected: !survivors.length || op.detected }));
      const ids = survivors.map(u => u.id);
      const environs = { ...state.environs, [dst.id]: { ...dst, unitIds: [...dst.unitIds, ...ids],
        operatives: applyMissionStackContagion([...dst.operatives, ...passengers], role) } };
      events.push({ kind: "unit.moved", data: { unitIds: ids, toEnvironId: dst.id } });
      return { state: { ...next, transit: null, units, environs,
        planets: recomputePlanetsControl(state, planets, environs, units, [dst.planetId]),
        movedUnitIds: [...(state.movedUnitIds ?? []), ...crossing.units.map(u => u.id)],
        movedOperativeIds: [...(state.movedOperativeIds ?? []), ...passengers.map(o => o.id)],
        hasActiveDecision: true, activeDecisionKind: "ops.move", activeDecisionOwnerRole: role,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 }, events, terminal: false, outcome: null };
    }
    case "item.respond": {
      const ctx = state.itemResponseContext ?? {};
      const role = state.activeDecisionOwnerRole ?? state.viewerRole;
      const id = data["possessionId"];
      const mode = data["pass"] || !operable(state,String(id)) ? undefined :
        state.possessions?.find(p => p.id === id)?.modes.find(m => m.id === data["modeId"]);
      const environs = { ...state.environs };
      const ownerEnv = typeof id === "string" ? Object.values(environs).find(e =>
        e.operatives.some(o => o.role === role && o.ownedPossessionIds?.includes(id))) : undefined;
      const owner = ownerEnv?.operatives.find(o => o.role === role && o.ownedPossessionIds?.includes(String(id)));
      const envId = String(ctx["environId"] ?? state.missionDraw?.environId ?? ownerEnv?.id ?? "");
      const env = environs[envId];
      let next: S = { ...state, ...clearDecisionMetadata(state), itemResponseContext: null,
        environs, obsSeq: state.obsSeq + 1 };
      let ignored = false;
      let negated = false;
      if (mode && owner && ownerEnv) {
        const { state: activated, spent } = activateItem(next, String(id), mode.id, mode.durability, chance, events, "item");
        next = activated;
        if (spent) {
          const ownedPossessionIds = owner.ownedPossessionIds!.filter(pid => pid !== id);
          environs[ownerEnv.id] = { ...ownerEnv, operatives: ownerEnv.operatives.map(op => op !== owner ? op :
            state.tier === "province" ? stripPossession(op,String(id)) :
            { ...op, ownedPossessionIds, possessionCount: op.possessionCount === null ? null : ownedPossessionIds.length }) };
        }
        for (const effect of mode.effects) {
          if (effect.kind === "ignore_event") {
            const tags = ctx["eventTags"];
            ignored = Array.isArray(tags) && effect.eventTags.some(t => tags.includes(t));
          } else if (effect.kind === "negate_mission") {
            negated = effect.codes.some(code => code === ctx["missionCode"]);
          } else if (effect.kind === "disable_enemy_operative") {
            const candidates = Object.values(environs).filter(e => effect.targetFilter.samePlanet
              ? e.planetId === ownerEnv.planetId : e.id === ownerEnv.id).flatMap(e => e.operatives.filter(o =>
                o.role !== role && !o.disabledThisPhase && (o.lane === "military_stack" ||
                  (o.lane === "mission_stack" && (!effect.targetFilter.detected || o.detected)))));
            const target = candidates.find(o => o.id === data["targetOperativeId"]) ??
              (state.tier === "province" ? orderedOperatives(state,candidates) :
                candidates.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
            const targetEnv = target?.environId ? environs[target.environId] : undefined;
            if (targetEnv) environs[targetEnv.id] = { ...targetEnv, operatives: targetEnv.operatives.map(o =>
              o === target ? { ...o, disabledThisPhase: true } : o) };
          } else if (effect.kind === "modify_stat" && effect.stat === "owner_choice") {
            const stats = next.operativeStatsById?.[owner.id];
            if (stats && (!effect.requireBasePositive || stats.combat > 0)) {
              next = { ...next, operativeStatsById: { ...next.operativeStatsById,
                [owner.id]: { ...stats, combat: stats.combat + effect.delta } },
                combatBoosts: [...(next.combatBoosts ?? []), {
                  id: owner.id, delta: effect.delta, turn: state.turn + 1, phase: state.phase,
                }] };
            }
          } else if (effect.kind === "claim_transport" && !owner.transportId) {
            const taken = new Set(Object.values(environs).flatMap(e => e.operatives.map(o => o.transportId)));
            const ship = state.transports?.filter(t => t.role === role && !taken.has(t.id) &&
              !effect.excludeTags.some(tag => t.tags?.includes(tag))).sort((a, b) => a.id < b.id ? -1 : 1)[0];
            const origin = environs[ownerEnv.id]!;
            if (ship) environs[origin.id] = { ...origin, operatives: origin.operatives.map(op =>
              op.id === owner.id ? { ...op, transportId: ship.id } : op) };
          } else if (effect.kind === "set_pdb_status") {
            const planet = state.planets[ownerEnv.planetId]!;
            next = { ...next, planets: recomputePlanetsControl(state, {
              ...state.planets, [planet.id]: { ...planet, pdbStatus: effect.status },
            }, environs, state.units, [planet.id]) };
          }
        }
      }
      const optOut = data["optOutTriggerKey"] ?? (data["optOut"] ? ctx["triggerKey"] : null);
      if (state.tier === "province" && next.province && typeof optOut === "string" && optOut === ctx["triggerKey"]) {
        const prior = next.province.itemRespondOptOutsByRole;
        next = { ...next, province: { ...next.province, itemRespondOptOutsByRole:
          { ...prior, [role]: [...new Set([...(prior?.[role] ?? []), optOut])] } } };
      }
      events.push({ kind: "item.responded", data: { environId: envId, pass: !!data["pass"], ignored, negated } });
      const resume = (follow: ActionPayload) => {
        const result = step(next, follow, chance);
        return { ...result, events: [...events, ...result.events] };
      };
      if (env && ctx["triggerKey"] === "military:leaders_named") {
        return resume({ type: "combat.declare", data: { attack: true, environId: envId, attackerRole: ctx["attackerRole"],
          attackerLeaderId: ctx["attackerLeaderId"], defenderLeaderId: ctx["defenderLeaderId"] } });
      }
      if (env && ctx["triggerKey"] === "combat:round_gt_1") {
        return { state: { ...next, hasActiveDecision: true, activeDecisionKind: "opcombat.posture",
          activeDecisionOwnerRole: role, activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          operativeCombatContext: state.tier === "province" ? { ...state.province?.operativeCombatContinuation,
            ...state.operativeCombatContext, ...ctx } : ctx }, events, terminal: false, outcome: null };
      }
      if (env && ctx["trigger"] === "on_action_card_drawn" && state.pendingMissionCard) {
        const key = data["optOutTriggerKey"] ?? (data["optOut"] ? ctx["triggerKey"] : null);
        if (typeof key === "string" && key.startsWith("event:")) {
          next = { ...next, eventOptOuts: [...new Set([...(state.eventOptOuts ?? []), key])] };
        }
        const deck = state.deck;
        if (deck?.resolvingCount) next = { ...next, deck: { ...deck, resolvingCount: deck.resolvingCount - 1,
          outsideDrawPile: [...deck.outsideDrawPile.slice(1), ...deck.outsideDrawPile.slice(0, 1)],
          discardPileCount: deck.discardPileCount + 1 } };
        return resume({ type: "missions.drawOrStop", data: { environId: envId, decision: ignored ? "letters" : "event" } });
      }
      if (env && ctx["trigger"] === "on_opponent_mission_success") {
        const group = env.missionGroups.find(g => !g.aborted && g.role !== role && (!ctx["groupId"] || g.id === ctx["groupId"]) && g.missionCode === ctx["missionCode"]);
        if (group) {
          const current = environs[envId]!;
          environs[envId] = { ...current, missionGroups: current.missionGroups.map(g => g !== group ? g : {
            ...g, aborted: negated, accumulatedLetters: g.accumulatedLetters + Number(ctx["completingLetter"] === true),
          }) };
          next = { ...next, pendingBankGroupIds: [group.id, ...(state.pendingBankGroupIds ?? []).filter(id => id !== group.id)] };
          return resume({ type: "missions.bankOrContinue", data: { environId: envId, groupId: group.id,
            decision: "bank", respondedGroupId: group.id, bonusResolved: ctx["bonus"] === true } });
        }
      }
      return { state: next, events, terminal: false, outcome: null };
    }
    case "event.chooseForce": {
      const ctx = state.operativeCombatContext;
      const env = state.environs[String(ctx?.["environId"])];
      const group = env?.missionGroups.find(g => g.id === ctx?.["groupId"]);
      const source = data["force"];
      if (!env || !group || (source !== "squad" && source !== "operatives")) {
        return { state, events, terminal: false, outcome: null };
      }
      const role = group.role === "insurgent" ? "hegemony" : "insurgent";
      const attackerIds = source === "squad" ? env.unitIds.filter(id => state.units[id]?.role === role)
        : env.operatives.filter(op => op.role === role && !op.disabledThisPhase &&
          (op.lane === "mission_stack" || op.lane === "military_stack")).map(op => op.id);
      return { state: { ...state, obsSeq: state.obsSeq + 1, hasActiveDecision: true,
        activeDecisionKind: "opcombat.engage", activeDecisionOwnerRole: role,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        operativeCombatContext: { source, environId: env.id, groupId: group.id, round: 1, passAllowed: false,
          allowedModes: source === "squad" ? ["firefight"] : ["hand_to_hand", "firefight"],
          attackerIds, defenderIds: group.memberIds } }, events, terminal: false, outcome: null };
    }
    case "turn.replaceTransport": {
      const id = data["operativeId"];
      const eligible = state.rewardContext?.["eligibleOperativeIds"];
      const pool = state.rewardContext?.["replacementTransportIds"];
      const areas = Object.values(state.environs);
      const area = areas.find(e => e.operatives.some(o => o.id === id && o.role === "hegemony" &&
        o.transportId === null && (o.lane === "mission_stack" || o.lane === "military_stack")));
      const transportId = state.transports?.filter(t => t.role === "hegemony" && t.reusableReplacementPool &&
        (!Array.isArray(pool) || pool.includes(t.id)) &&
        !areas.some(e => e.operatives.some(o => o.transportId === t.id))).map(t => t.id).sort()[0];
      let next: S = { ...state, rewardContext: null, activeDecisionKind: "turn.replaceTransport" };
      if (area && transportId && (!Array.isArray(eligible) || eligible.includes(id))) {
        const operatives = area.operatives.map(o => o.id === id ? { ...o, transportId } : o);
        next = { ...next, environs: { ...state.environs, [area.id]: { ...area, operatives } } };
        events.push({ kind: "transport.replacement_granted", data: { operativeId: id, transportId, environId: area.id } });
      }
      return advancePhaseStep(next, chance, events);
    }
    case "opcombat.engage":
    case "opcombat.posture":
    case "opcombat.allocateWounds":
    case "opcombat.resolveDisabled": {
      const combat = stepOperativeCombat(state, action, chance, step);
      if (state.postLossEnvironId && !combat.state.hasActiveDecision) {
        return finishLossCombat(combat.state, combat.state.environs[state.postLossEnvironId]!, chance, [...combat.events]);
      }
      if (state.pendingMissionSearch && !combat.state.hasActiveDecision) {
        return finishMissionSearch(combat.state, [...combat.events]);
      }
      if (!state.pendingMissionCard || combat.state.hasActiveDecision) return combat;
      const resumed = step(combat.state, { type: "missions.drawOrStop", data: { decision: "resume" } }, chance);
      return { ...resumed, events: [...combat.events, ...resumed.events] };
    }
    case "reward.assign": {
      const ctx = state.rewardContext;
      const id = ctx?.["possessionId"];
      const area = state.environs[String(ctx?.["environId"])];
      const recipient = data["recipientOperativeId"];
      const eligible = ctx?.["eligibleOperativeIds"];
      if (!ctx || !area || typeof id !== "string" || typeof recipient !== "string" ||
          !Array.isArray(eligible) || !eligible.includes(recipient)) return { state, events, terminal: false, outcome: null };
      const remaining = ctx["remaining"];
      const next: S = { ...state, ...clearDecisionMetadata(state), rewardContext: null,
        obsSeq: state.obsSeq + 1, environs: { ...state.environs, [area.id]: grantPossession(area, recipient, id) } };
      events.push({ kind: "possession.acquired", data: { operativeId: recipient, possessionId: id } });
      const more = Array.isArray(remaining) && remaining.length > 0;
      if (!more && state.pendingIntelResponse) {
        return { state: { ...next, hasActiveDecision: true, activeDecisionOwnerRole: "insurgent",
          activeDecisionKind: "item.respond", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          pendingIntelResponse: null, itemResponseContext: { ...state.pendingIntelResponse,
            trigger: "on_opponent_mission_success", triggerKey: "mission:hegemony_I", missionCode: "I" } },
          events, terminal: false, outcome: null };
      }
      const spawn = ctx["spawn"] as RulesState["rebellion"];
      if (!more && spawn) return continueRebellion<S>({ ...next, rebellion: { ...spawn,
        ...(!!ctx["cleanup"] && { cleanupEnvironId: area.id, bonusPending: !!ctx["bonusPending"] }) } }, chance, events);
      const kind = more ? "reward.assign" : state.pendingBankGroupIds?.length ? "missions.bankOrContinue"
        : ctx["bonusPending"] ? "missions.bonusOrder" : null;
      if (kind) return { state: { ...next, hasActiveDecision: true, activeDecisionKind: kind,
        activeDecisionOwnerRole: state.activeTurnRole, activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        rewardContext: more ? { ...ctx, ...remaining[0], remaining: remaining.slice(1) } : null },
        events, terminal: false, outcome: null };
      if (ctx["cleanup"]) {
        const result = step(next, { type: "missions.drawOrStop", data: { decision: "stop", environId: area.id } }, chance);
        return { ...result, events: [...events, ...result.events] };
      }
      return { state: next, events, terminal: false, outcome: null };
    }
    case "custody.reassignTransport": {
      const ctx = state.prisonerContext;
      const env = state.environs[String(ctx?.["environId"])];
      const ship = data["transportId"];
      const owner = data["ownerOperativeId"] ?? null;
      const eligible = ctx?.["eligibleOwnerIds"];
      const role = state.activeDecisionOwnerRole ?? state.viewerRole;
      if (!env || typeof ship !== "string" || ship !== ctx?.["transportId"] ||
          (owner !== null && (!Array.isArray(eligible) || !eligible.includes(owner) ||
            !env.operatives.some(op => op.id === owner && op.role === role && !op.transportId &&
              (op.lane === "mission_stack" || op.lane === "military_stack"))))) {
        return { state, events, terminal: false, outcome: null };
      }
      const operatives = env.operatives.map(op => op.id === owner
        ? { ...op, transportId: ship, transportDamaged: !!ctx?.["transportDamaged"] }
        : op.transportId === ship ? { ...op, transportId: null, transportDamaged: false } : op);
      const next: S = { ...state, ...clearDecisionMetadata(state), prisonerContext: null, obsSeq: state.obsSeq + 1,
        environs: { ...state.environs, [env.id]: { ...env, operatives } } };
      const stabilized = reconcileCustody(next, events);
      if (state.tier === "province" && state.province?.missionSelectionContinuation?.stage === "resolving" && !state.missionDraw)
        return resumeProvinceMissions(stabilized, chance, events);
      return { state: stabilized, events, terminal: false, outcome: null };
    }
    case "custody.assignGuard": {
      const ctx = state.prisonerContext;
      const env = state.environs[String(ctx?.["environId"])];
      const guard = data["guardId"];
      const eligible = ctx?.["eligibleGuardIds"];
      if (!env || typeof guard !== "string" || !Array.isArray(eligible) || !eligible.includes(guard) ||
          data["prisonerId"] !== ctx?.["prisonerId"]) return { state, events, terminal: false, outcome: null };
      const operatives = env.operatives.map(o => o.id === data["prisonerId"] ? { ...o, guardedById: guard } : o);
      const next: S = { ...state, ...clearDecisionMetadata(state), prisonerContext: null, obsSeq: state.obsSeq + 1,
        environs: { ...state.environs, [env.id]: { ...env, operatives } } };
      const stabilized = reconcileCustody(next, events);
      if (state.tier === "province" && state.province?.missionSelectionContinuation?.stage === "resolving" && !state.missionDraw)
        return resumeProvinceMissions(stabilized, chance, events);
      return { state: stabilized, events, terminal: false, outcome: null };
    }
    case "ops.reorganize": {
      const environs = { ...state.environs };
      const offered = state.reorganizationContext?.["eligibleEnvironIds"];
      if (data["pass"] === true) return advancePhaseStep(state, chance, events);
      if (typeof data["environId"] !== "string" || (state.reorganizationContext?.["environId"] &&
          data["environId"] !== state.reorganizationContext["environId"])) {
        return { state, events, terminal: false, outcome: null };
      }
      const mission = data["missionStackOperativeIds"];
      const military = data["militaryStackOperativeIds"];
      for (const env of Object.values(environs)) {
        if (env.id !== data["environId"]) continue;
        const ops = env.operatives.map(op => {
          if (op.role !== state.activeTurnRole || (op.lane !== "mission_stack" && op.lane !== "military_stack")) return op;
          if (Array.isArray(military) && military.includes(op.id)) return { ...op, lane: "military_stack" as const };
          if (op.lane !== "mission_stack" && Array.isArray(mission) && mission.includes(op.id)) return { ...op, lane: "mission_stack" as const, detected: false };
          return op;
        });
        environs[env.id] = { ...env, operatives: applyMissionStackContagion(ops, state.activeTurnRole) };
      }
      const remaining = Array.isArray(offered) ? offered.filter(id => id !== data["environId"]) : [];
      if (remaining.length) return { state: { ...state, environs, obsSeq: state.obsSeq + 1,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        reorganizationContext: { environId: remaining[0], eligibleEnvironIds: remaining } },
        events, terminal: false, outcome: null };
      return advancePhaseStep<S>({ ...state, environs }, chance, events);
    }
    case "ops.prisoners": {
      const role = state.activeTurnRole;
      const environs = { ...state.environs };
      const offered = state.prisonerContext?.["prisonerIds"];
      const assignments = data["assignments"];
      for (const entry of Array.isArray(assignments) ? assignments : []) {
        const prisonerId = entry?.prisonerId;
        const guardId = entry?.guardId;
        const env = Object.values(environs).find(e => e.operatives.some(op =>
          op.id === prisonerId && op.lane === "prisoner" && op.role !== role));
        if (!env || (Array.isArray(offered) && !offered.includes(prisonerId)) ||
            !(env.unitIds.some(id => id === guardId && state.units[id]?.role === role) ||
              env.operatives.some(op => op.id === guardId && op.role === role &&
                (op.lane === "mission_stack" || op.lane === "military_stack")))) {
          return { state, events, terminal: false, outcome: null };
        }
        environs[env.id] = { ...env, operatives: env.operatives.map(op =>
          op.id === prisonerId ? { ...op, guardedById: guardId } : op) };
      }
      return { state: { ...state, environs, prisonerContext: null, obsSeq: state.obsSeq + 1,
        hasActiveDecision: true, activeDecisionKind: "ops.move", activeDecisionOwnerRole: role,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 }, events, terminal: false, outcome: null };
    }
    case "ops.begin_movement": {
      const id = data["repairBaseId"];
      const planet = typeof id === "string" ? state.planets[id] : undefined;
      if (planet) {
        const military = planet.environIds.flatMap(eid => state.environs[eid]?.unitIds ?? []);
        if (canRepairBase(state.turn, state.activeTurnRole, planet,
            military.some(uid => state.units[uid]?.role === "hegemony"),
            military.some(uid => state.units[uid]?.role === "insurgent"), state)) {
          state = { ...state, planets: recomputePlanetsControl(state, { ...state.planets,
            [planet.id]: { ...planet, pdbStatus: "up" } }, state.environs, state.units, [planet.id]) };
          events.push({ kind: "pdb.repaired", data: { planetId: planet.id, pdbLevel: planet.pdbLevel } });
        }
      }
      // 5069363202: Keep movement phase active after ops.begin_movement and transition prompt to ops.move
      const nextState = {
        ...state,
        obsSeq: state.obsSeq + 1,
        hasActiveDecision: true,
        ...(state.activeDecisionOwnerRole !== undefined
          ? {
              activeDecisionKind: "ops.move" as const,
              activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
            }
          : {}),
      } as S;
      events.push({
        kind: "movement.begun",
        data: { role: state.activeTurnRole, phase: state.phase },
      });
      return { state: nextState, events, terminal: false, outcome: null };
    }

    case "reaction.move":
    case "ops.move":
    case "move_unit": {
      if (data["pass"] === true || data["done"] === true) {
        return advancePhaseStep(state, chance, events);
      }

      const toEnvironId = (data["destinationEnvironId"] ?? data["toEnvironId"]) as EnvironId | undefined;
      if (toEnvironId === undefined) {
        return { state, events, terminal: false, outcome: null };
      }
      const dstEnv = state.environs[toEnvironId];
      if (dstEnv === undefined) {
        return { state, events, terminal: false, outcome: null };
      }

      const reaction = action.type === "reaction.move" ? state.reactionContext : null;
      const used = (reaction?.["usedMoverIds"] ?? []) as readonly string[];
      function continueReaction(next: S, movers: readonly string[]): S {
        if (!reaction) return next;
        const destinations = (reaction["eligibleDestinationIds"] ?? []) as readonly string[];
        const remaining = destinations.filter(id => id !== toEnvironId);
        if (!remaining.length) return next;
        return {
          ...next, hasActiveDecision: true, activeDecisionKind: "reaction.move",
          activeDecisionOwnerRole: state.activeDecisionOwnerRole ?? state.viewerRole,
          activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          reactionContext: { eligibleDestinationIds: remaining, usedMoverIds: [...used, ...movers] },
        };
      }

      // Collect ALL valid mobile unmoved military units in escortUnitIds / cohortIds / unitId (5068733133)
      const movedSet = new Set<UnitId>(reaction ? used : state.movedUnitIds ?? []);
      const candidateUnitIds: UnitId[] = [];
      const seenUnitIds = new Set<UnitId>();
      const pushCandidateUnit = (id: unknown): void => {
        if (typeof id !== "string" || seenUnitIds.has(id)) return;
        const u = state.units[id];
        if (u !== undefined && u.mobile && !movedSet.has(id)) {
          seenUnitIds.add(id);
          candidateUnitIds.push(id);
        }
      };
      if (Array.isArray(data["escortUnitIds"])) {
        for (const id of data["escortUnitIds"]) pushCandidateUnit(id);
      }
      if (Array.isArray(data["cohortIds"])) {
        for (const id of data["cohortIds"]) pushCandidateUnit(id);
      }
      if (typeof data["unitId"] === "string") {
        pushCandidateUnit(data["unitId"]);
      }

      if (candidateUnitIds.length === 0) {
        // Operative-only movement (`mode: "foot"` or `"transport"`) via passengerIds / cohortIds / pilotId (5068849371)
        const rawOpIds: string[] = [];
        const seenOpIds = new Set<string>();
        const pushOpId = (id: unknown): void => {
          if (typeof id === "string" && !seenOpIds.has(id) && state.units[id] === undefined) {
            seenOpIds.add(id);
            rawOpIds.push(id);
          }
        };
        if (action.type === "reaction.move") pushOpId(data["operativeId"]);
        if (typeof data["pilotId"] === "string") pushOpId(data["pilotId"]);
        if (Array.isArray(data["passengerIds"])) {
          for (const id of data["passengerIds"]) pushOpId(id);
        }
        if (Array.isArray(data["cohortIds"])) {
          for (const id of data["cohortIds"]) pushOpId(id);
        }
        if (rawOpIds.length === 0) {
          return { state, events, terminal: false, outcome: null };
        }

        const requestedOriginId =
          typeof data["originEnvironId"] === "string" ? data["originEnvironId"] : undefined;
        let opSrcEnv: RulesEnvironState | undefined =
          requestedOriginId !== undefined ? state.environs[requestedOriginId] : undefined;
        if (opSrcEnv === undefined) {
          for (const env of Object.values(state.environs)) {
            if (env.operatives.some((o) => rawOpIds.includes(o.id))) {
              opSrcEnv = env;
              break;
            }
          }
        }
        if (opSrcEnv === undefined || opSrcEnv.id === dstEnv.id) {
          return { state, events, terminal: false, outcome: null };
        }

        const movedOpIdsSet = new Set<string>(reaction ? used : state.movedOperativeIds ?? []);
        const moverOps = opSrcEnv.operatives.filter(
          (o) =>
            seenOpIds.has(o.id) &&
            !movedOpIdsSet.has(o.id) &&
            !o.disabledThisPhase &&
            (o.lane === "mission_stack" || o.lane === "military_stack"),
        );
        if (moverOps.length === 0) {
          return { state, events, terminal: false, outcome: null };
        }

        const moverRole = moverOps[0]!.role;
        const sameRoleOps = moverOps.filter((o) => o.role === moverRole);
        const mode =
          action.type === "reaction.move" && typeof data["transportId"] === "string" ? "transport" :
          typeof data["mode"] === "string"
            ? data["mode"]
            : opSrcEnv.planetId === dstEnv.planetId
              ? "foot"
              : "transport";

        // Foot movement cannot cross planets, and foot movers must not have already actedThisTurn
        if (mode === "foot") {
          if (opSrcEnv.planetId !== dstEnv.planetId) {
            return { state, events, terminal: false, outcome: null };
          }
          if (action.type !== "reaction.move" && sameRoleOps.every((o) => o.actedThisTurn)) {
            return { state, events, terminal: false, outcome: null };
          }
        }

        const usedTransportId =
          typeof data["transportId"] === "string" ? data["transportId"] : undefined;
        const usedPilotId =
          typeof data["pilotId"] === "string" ? data["pilotId"] : sameRoleOps[0]?.id;
        let detectedOnArrival = mode === "transport" && sameRoleOps.some(op => op.detected);
        let eliminatedInTransit = false;
        const departingShip = usedTransportId ?? sameRoleOps.find(op => op.id === usedPilotId)?.transportId;
        let shipDamaged = !!departingShip && sameRoleOps.some(op =>
          op.transportId === departingShip && op.transportDamaged);
        // Resolve transport detection for BOTH interplanetary (departure then arrival, 5069214187)
        // AND same-planet transport movement (5068903242); `mode: "foot"` skips detection.
        if (mode === "transport") {
          const legs: readonly {
            readonly leg: "departure" | "arrival" | "intra_planet";
            readonly planetId: PlanetId;
          }[] =
            opSrcEnv.planetId !== dstEnv.planetId
              ? [
                  { leg: "departure", planetId: opSrcEnv.planetId },
                  { leg: "arrival", planetId: dstEnv.planetId },
                ]
              : [{ leg: "intra_planet", planetId: dstEnv.planetId }];

          const evasion = typeof data["evasion"] === "number" ? data["evasion"] : 3;
          const declared = data["declaredItemIds"];
          const effectivePdbDelta = detectionBaseDelta(state.possessions ?? [], Array.isArray(declared)
            ? declared.filter(id => operable(state,id) && sameRoleOps.some(op => op.ownedPossessionIds?.includes(id))) : []);
          const ship = departingShip;
          const shipStats = ship ? state.transportStatsById[ship] : undefined;
          const navigation = usedPilotId ? state.pilotNavigationById[usedPilotId] : undefined;
          // Retain explicit stats for synthetic positions without catalog entries.
          const maneuver = shipStats?.maneuver ?? (
            typeof data["maneuver"] === "number"
              ? data["maneuver"]
              : evasion >= 2
                ? Math.ceil(evasion / 2)
                : 0);
          const pilotNavigation = navigation ?? (
            typeof data["pilotNavigation"] === "number"
              ? Math.max(1, data["pilotNavigation"])
              : evasion >= 2
                ? Math.floor(evasion / 2)
                : 1);
          const evasionExtraShift =
            shipStats?.maneuver === undefined && typeof data["maneuver"] !== "number" && evasion <= 0 ? -1 : 0;

          for (const { leg, planetId } of legs) {
            if (eliminatedInTransit) break;
            const planet = state.planets[planetId];
            if (
              planet !== undefined &&
              planet.actualController !== moverRole &&
              planet.actualController !== "neither" &&
              planet.pdbStatus === "up"
            ) {
              if (state.optionalDetection && !reaction && ship && usedPilotId) {
                const passengers = sameRoleOps.map(op => ({ ...op, environId: dstEnv.id,
                  actedThisTurn: op.id === usedPilotId || op.actedThisTurn,
                  detected: leg === "arrival" ? detectedOnArrival : op.detected }));
                return { state: { ...state, obsSeq: state.obsSeq + 1, hasActiveDecision: true,
                  activeDecisionOwnerRole: planet.actualController as Role, activeDecisionKind: "base.detect",
                  activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
                  environs: { ...state.environs, [opSrcEnv.id]: { ...opSrcEnv,
                    operatives: opSrcEnv.operatives.filter(op => !sameRoleOps.includes(op)) } },
                  transit: { planetId, destinationEnvironId: dstEnv.id, units: [], passengers,
                    detection: { leg, pilotId: usedPilotId, transportId: ship, effectivePdbDelta, damaged: shipDamaged } } },
                  events, terminal: false, outcome: null };
              }
              const profile = buildDetectionProfile({
                maneuver,
                pilotNavigation,
                ignorePilotNavCap: shipStats?.ignorePilotNavCap ?? false,
                baseLevel: Math.max(0, Math.min(2, planet.pdbLevel)) as PdbLevel,
                effectivePdbDelta, alreadyDetected: detectedOnArrival,
                ...(evasionExtraShift !== 0 ? { extraColumnShift: evasionExtraShift } : {}),
                config: state.ruleset ?? DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
              });
              const detDie = profile.consumesRng
                ? chance.resolve(makeDieRollNode(`detect_${leg}_${planetId}`, 6))
                : 1;
              const detRes = resolveDetectionRoll(profile, detDie, state.tableOverrides);
              events.push({
                kind: "detection.resolved",
                data: {
                  leg,
                  planetId,
                  die: detDie,
                  columnKey: profile.finalColumnKey,
                  outcome: shipDamaged && detRes.outcome === "Dd" ? "E" : detRes.outcome,
                },
              });
              if (detRes.outcome === "E") {
                eliminatedInTransit = true;
              } else if (detRes.outcome === "Dd") {
                if (shipDamaged) {
                  eliminatedInTransit = true;
                } else {
                  shipDamaged = true;
                  detectedOnArrival = true;
                }
              } else {
                // U clears detection from the previous leg, but never repairs the ship.
                detectedOnArrival = detRes.outcome === "D";
              }
            } else if (leg === "departure") {
              // ERR-01: ineligible departure clears detected before arrival check
              detectedOnArrival = false;
            }
          }
        }

        const movedOpIdSet = new Set(sameRoleOps.map((o) => o.id));
        const nextSrcOps = opSrcEnv.operatives.filter((o) => !movedOpIdSet.has(o.id));
        let nextEliminated = state.eliminatedOperativesByRole;
        let nextDstOps = dstEnv.operatives;

        if (eliminatedInTransit) {
          const curElim = nextEliminated ?? { insurgent: 0, hegemony: 0 };
          nextEliminated = {
            insurgent:
              curElim.insurgent + (moverRole === "insurgent" ? sameRoleOps.length : 0),
            hegemony:
              curElim.hegemony + (moverRole === "hegemony" ? sameRoleOps.length : 0),
          };
        } else {
          const arrivedOps = sameRoleOps.map((o) => {
            const losesTransport =
              mode === "transport" && shipDamaged &&
              ((usedTransportId !== undefined && o.transportId === usedTransportId) ||
                (usedPilotId !== undefined && o.id === usedPilotId) ||
                (usedTransportId === undefined && usedPilotId === undefined && o.transportId !== null));
            // 5069319753: Preserve passive passengers' `actedThisTurn` on transport movement;
            // only foot movers and the active transport pilot set `actedThisTurn: true`.
            const nextActedThisTurn =
              mode === "foot"
                ? true
                : o.id === usedPilotId
                  ? true
                  : o.actedThisTurn;
            return {
              ...o,
              environId: toEnvironId,
              ...(action.type === "reaction.move" ? { lane: "mission_stack" as const } : {}),
              actedThisTurn: action.type === "reaction.move" ? o.actedThisTurn : nextActedThisTurn,
              detected: mode === "foot" ? false : detectedOnArrival,
              ...(losesTransport ? { transportId: null, transportDamaged: false } : {}),
            };
          });
          nextDstOps = applyMissionStackContagion([...dstEnv.operatives, ...arrivedOps], moverRole);
        }

        const nextEnvirons: RulesState["environs"] = {
          ...state.environs,
          [opSrcEnv.id]: { ...opSrcEnv, operatives: nextSrcOps },
          ...(eliminatedInTransit ? {} : { [dstEnv.id]: { ...dstEnv, operatives: nextDstOps } }),
        };

        const nextState = {
          ...state,
          ...clearDecisionMetadata(state),
          obsSeq: state.obsSeq + 1,
          environs: nextEnvirons,
          movedOperativeIds: [...(state.movedOperativeIds ?? []), ...sameRoleOps.map((o) => o.id)],
          ...(eliminatedInTransit && {
            unavailablePossessionIds: [...(state.unavailablePossessionIds ?? []), ...sameRoleOps.flatMap(o => o.ownedPossessionIds ?? [])],
            transports: state.transports?.filter(t => t.id !== departingShip) ?? [],
          }),
          ...(nextEliminated !== undefined ? { eliminatedOperativesByRole: nextEliminated } : {}),
        } as S;

        events.push({
          kind: "operative.moved",
          data: {
            operativeIds: sameRoleOps.map((o) => o.id),
            fromEnvironId: opSrcEnv.id,
            toEnvironId,
            mode,
            eliminatedInTransit,
          },
        });
        return { state: continueReaction(nextState, sameRoleOps.map(o => o.id)), events, terminal: false, outcome: null };
      }

      const requestedOriginId =
        typeof data["originEnvironId"] === "string" ? data["originEnvironId"] : undefined;
      const firstUnit = state.units[candidateUnitIds[0]!]!;
      const originEnvironId =
        requestedOriginId !== undefined && state.environs[requestedOriginId] !== undefined
          ? requestedOriginId
          : firstUnit.environId;
      const srcEnv = state.environs[originEnvironId];
      if (srcEnv === undefined || srcEnv.id === dstEnv.id) {
        return { state, events, terminal: false, outcome: null };
      }

      const moverRole = firstUnit.role;
      const movingUnits = candidateUnitIds
        .map((id) => state.units[id]!)
        .filter((u) => u.environId === srcEnv.id && u.role === moverRole);
      if (movingUnits.length === 0) {
        return { state, events, terminal: false, outcome: null };
      }

      // Collect any accompanying operatives in cohortIds / passengerIds
      const movedEscortOpSet = new Set<string>(reaction ? used : state.movedOperativeIds ?? []);
      const movingOpIdSet = new Set<string>();
      const rawCohortOps = [
        ...(action.type === "reaction.move" ? [data["operativeId"]] : []),
        ...(Array.isArray(data["cohortIds"]) ? data["cohortIds"] : []),
        ...(Array.isArray(data["passengerIds"]) ? data["passengerIds"] : []),
      ];
      for (const id of rawCohortOps) {
        if (typeof id !== "string" || state.units[id] !== undefined || movedEscortOpSet.has(id)) continue;
        const op = srcEnv.operatives.find(
          (o) =>
            o.id === id &&
            o.role === moverRole &&
            !o.disabledThisPhase &&
            (o.lane === "mission_stack" || o.lane === "military_stack"),
        );
        if (op !== undefined) movingOpIdSet.add(op.id);
      }

      const movingUnitIdSet = new Set(movingUnits.map(u => u.id));
      const nextUnits = { ...state.units };
      if (srcEnv.planetId !== dstEnv.planetId) {
        const base = [state.planets[srcEnv.planetId], state.planets[dstEnv.planetId]].find(p =>
          p && p.actualController !== moverRole && p.actualController !== "neither" &&
          p.pdbStatus === "up" && (p.pdbLevel === 1 || p.pdbLevel === 2));
        if (base) {
          for (const id of movingUnitIdSet) delete nextUnits[id];
          const environs = { ...state.environs, [srcEnv.id]: { ...srcEnv,
            unitIds: srcEnv.unitIds.filter(id => !movingUnitIdSet.has(id)),
            operatives: srcEnv.operatives.filter(o => !movingOpIdSet.has(o.id)) } };
          return { state: { ...state, ...clearDecisionMetadata(state), units: nextUnits, environs,
            planets: recomputePlanetsControl(state, state.planets, environs, nextUnits, [srcEnv.planetId]),
            transit: { planetId: base.id, destinationEnvironId: dstEnv.id, units: movingUnits,
              passengers: srcEnv.operatives.filter(o => movingOpIdSet.has(o.id)) },
            obsSeq: state.obsSeq + 1, hasActiveDecision: true, activeDecisionKind: "base.fire",
            activeDecisionOwnerRole: base.actualController,
            activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 }, events, terminal: false, outcome: null };
        }
      }
      const survivingUnitIds = [...movingUnitIdSet];
      for (const u of movingUnits) nextUnits[u.id] = { ...u, environId: toEnvironId };
      const nextSrcUnitIds = srcEnv.unitIds.filter((id) => !movingUnitIdSet.has(id));
      const nextDstUnitIds =
        survivingUnitIds.length > 0 ? [...dstEnv.unitIds, ...survivingUnitIds] : dstEnv.unitIds;

      let nextSrcOps = srcEnv.operatives;
      let nextDstOps = dstEnv.operatives;
      if (movingOpIdSet.size > 0) {
        const movedOps = srcEnv.operatives
          .filter((o) => movingOpIdSet.has(o.id))
          .map((o) => ({
            ...o,
            environId: toEnvironId,
            lane: "military_stack" as const,
          }));
        nextSrcOps = srcEnv.operatives.filter((o) => !movingOpIdSet.has(o.id));
        nextDstOps = applyMissionStackContagion([...dstEnv.operatives, ...movedOps], moverRole);
      }

      const nextEnvirons: RulesState["environs"] = {
        ...state.environs,
        [srcEnv.id]: { ...srcEnv, unitIds: nextSrcUnitIds, operatives: nextSrcOps },
        ...(survivingUnitIds.length > 0 || movingOpIdSet.size > 0
          ? { [dstEnv.id]: { ...dstEnv, unitIds: nextDstUnitIds, operatives: nextDstOps } }
          : {}),
      };
      const nextPlanets = recomputePlanetsControl(
        state,
        state.planets,
        nextEnvirons,
        nextUnits,
        [srcEnv.planetId, dstEnv.planetId],
      );
      const nextMovedUnitIds = [...(state.movedUnitIds ?? []), ...movingUnits.map((u) => u.id)];
      const nextMovedOpIds =
        movingOpIdSet.size > 0
          ? [...(state.movedOperativeIds ?? []), ...movingOpIdSet]
          : state.movedOperativeIds;

      const nextState = {
        ...state,
        ...clearDecisionMetadata(state),
        obsSeq: state.obsSeq + 1,
        planets: nextPlanets,
        units: nextUnits,
        environs: nextEnvirons,
        movedUnitIds: nextMovedUnitIds,
        ...(nextMovedOpIds !== undefined ? { movedOperativeIds: nextMovedOpIds } : {}),
      } as S;

      if (survivingUnitIds.length > 0) {
        events.push({
          kind: "unit.moved",
          data: {
            unitId: survivingUnitIds[0]!,
            unitIds: survivingUnitIds,
            fromEnvironId: srcEnv.id,
            toEnvironId,
          },
        });
      }
      return { state: continueReaction(nextState, [...movingUnits.map(u => u.id), ...movingOpIdSet]), events, terminal: false, outcome: null };
    }

    case "combat.order": {
      const id = data["environId"];
      if (typeof id !== "string" || !state.environs[id] || state.resolvedCombatEnvironIds?.includes(id)) {
        return { state, events, terminal: false, outcome: null };
      }
      events.push({ kind: "combat.ordered", data: { environId: id } });
      return {
        state: {
          ...state, obsSeq: state.obsSeq + 1, orderedCombatEnvironId: id,
          hasActiveDecision: true, activeDecisionOwnerRole: state.activeTurnRole,
          activeDecisionKind: "combat.declare", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        } as S,
        events, terminal: false, outcome: null,
      };
    }

    case "rebellion.purchase": {
      const spawn = state.rebellion;
      const placement = spawn?.placements[0];
      const env = placement && state.environs[placement.environId];
      const ids = data["unitTemplateIds"];
      if (!spawn || !placement || !env || !Array.isArray(ids) ||
          (data["environId"] !== undefined && data["environId"] !== env.id)) {
        return { state, events, terminal: false, outcome: null };
      }
      const units = { ...state.units };
      const unitIds = [...env.unitIds];
      const withheld = [...(state.withheldRebels ?? [])];
      let fp = placement.availableFp;
      const province = state.tier === "province" && state.province;
      const pool = { ...state.province?.unitPoolRemaining };
      let count = province ? stacking(state, env.id, "insurgent") : unitIds.filter(id => units[id]?.role === "insurgent").length;
      const ordered = province ? (state.unitTemplates ?? []).flatMap(t => ids.filter(id => id === t.id)) : ids;
      if (ordered.length !== ids.length) return { state, events, terminal: false, outcome: null };
      for (const templateId of ordered) {
        const base = state.unitTemplates?.find(t => t.id === templateId && t.role === "insurgent" &&
          (province || !t.environAffinity || t.environAffinity === env.environType));
        const tpl = province && base ? resolveEffectiveUnitTemplate(base, "province") : base;
        if (province && tpl) {
          if (!templateSupportsEnvironType(tpl, env.environType as EnvironType) || (pool[tpl.id] ?? 0) < 1)
            return { state, events, terminal: false, outcome: null };
          pool[tpl.id]!--;
        }
        if (!tpl || tpl.forcePointCost > fp) return { state, events, terminal: false, outcome: null };
        fp -= tpl.forcePointCost;
        const id = "reb_" + state.obsSeq + "_" + (unitIds.length + withheld.length);
        const unit: RulesUnitState = { id, templateId: tpl.id, role: "insurgent", environId: env.id,
          environCombat: tpl.environCombat, mobile: tpl.mobile, revealed: true,
          ...(tpl.environAffinity && { environAffinity: tpl.environAffinity }) };
        if (province) {
          const placed = { ...unit, spaceCombat: tpl.spaceCombat, ...(tpl.unitClass && { unitClass: tpl.unitClass }),
            creationOrdinal: Object.keys(units).length + withheld.length + 1 };
          if (tpl.unitClass !== "specialist_ambush" && count++ >= (env.size ?? Infinity))
            withheld.push({ ...placed, status: "withheld" });
          else { units[id] = { ...placed, status: "on_map" }; unitIds.push(id); }
        } else if (count++ >= (env.size ?? Infinity)) withheld.push(unit);
        else { units[id] = unit; unitIds.push(id); }
      }
      const contested = unitIds.length > env.unitIds.length && env.unitIds.some(id => units[id]?.role === "hegemony");
      events.push({ kind: "rebellion.purchased", data: { environId: env.id, spentFp: placement.availableFp - fp } });
      return continueRebellion<S>({ ...state, units, withheldRebels: withheld,
        ...(province && { province: { ...province, unitPoolRemaining: pool } }),
        environs: { ...state.environs, [env.id]: { ...env, unitIds } },
        rebellion: { ...spawn, placements: spawn.placements.slice(1),
          battles: contested ? [...spawn.battles, env.id] : spawn.battles } }, chance, events);
    }
    case "rebellion.attack": {
      const spawn = state.rebellion;
      const id = spawn?.battles[0];
      if (!spawn || !id) return { state, events, terminal: false, outcome: null };
      const attack = data["attack"] === true;
      const next: S = { ...state, rebellion: { ...spawn, battles: spawn.battles.slice(1), inCombat: attack } };
      if (!attack) return continueRebellion(next, chance, events);
      const leader: S = { ...next, activeDecisionOwnerRole: "insurgent", activeDecisionKind: "combat.nameLeader",
        leaderContext: { environId: id, side: "attacker" }, obsSeq: state.obsSeq + 1,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 };
      if (state.environs[id]?.operatives.some(op => op.role === "insurgent" && !op.disabledThisPhase &&
          (op.lane === "mission_stack" || op.lane === "military_stack") &&
          (state.operativeStatsById?.[op.id]?.leadership ?? 0) > 0)) {
        return { state: leader, events, terminal: false, outcome: null };
      }
      return step(leader, { type: "combat.nameLeader", data: { leaderId: null } }, chance);
    }
    case "combat.nameLeader": {
      const ctx = state.leaderContext;
      const id = ctx?.["environId"] ?? state.orderedCombatEnvironId;
      const env = typeof id === "string" ? state.environs[id] : undefined;
      if (!env) return { state, events, terminal: false, outcome: null };
      const role = state.activeDecisionOwnerRole ?? state.viewerRole;
      const opponent = role === "insurgent" ? "hegemony" : "insurgent";
      const defending = ctx?.["side"] === "defender";
      const attackerRole = defending ? opponent : role;
      const eligible = env.operatives.filter(op => !op.disabledThisPhase &&
        (op.lane === "mission_stack" || op.lane === "military_stack") &&
        (state.operativeStatsById?.[op.id]?.leadership ?? 0) >= 1);
      const leader = eligible.find(op => op.role === role && op.id === data["leaderId"]);
      const updated: RulesEnvironState = !leader ? env : { ...env,
        operatives: env.operatives.map(op => op !== leader ? op : { ...op, lane: "military_stack", actedThisTurn: true }),
        missionGroups: env.missionGroups.map(g => {
          if (g.aborted || !g.memberIds.includes(leader.id)) return g;
          const memberIds = g.memberIds.filter(mid => mid !== leader.id);
          return { ...g, memberIds, aborted: !memberIds.length };
        }),
      };
      const battle = { environId: env.id, planetId: env.planetId, attackerRole,
        attackerLeaderId: defending ? ctx?.["attackerLeaderId"] ?? null : leader?.id ?? null,
        defenderLeaderId: defending ? leader?.id ?? null : null };
      const next: S = { ...state, ...clearDecisionMetadata(state), leaderContext: null,
        environs: { ...state.environs, [env.id]: updated } };
      const decision = { obsSeq: state.obsSeq + 1, hasActiveDecision: true,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 };
      if (!defending && eligible.some(op => op.role === opponent)) {
        return { state: { ...next, ...decision, activeDecisionKind: "combat.nameLeader",
          activeDecisionOwnerRole: opponent, leaderContext: { ...battle, side: "defender" } },
          events, terminal: false, outcome: null };
      }
      if ((battle.attackerLeaderId || battle.defenderLeaderId) &&
          !(state.tier === "province" && state.province?.itemRespondOptOutsByRole?.insurgent?.includes("military:leaders_named")) &&
          Object.values(next.environs).some(e => e.planetId === env.planetId && e.operatives.some(op =>
            op.role === "insurgent" && !op.disabledThisPhase && (op.lane === "mission_stack" || op.lane === "military_stack")))) {
        return { state: { ...next, ...decision, activeDecisionKind: "item.respond", activeDecisionOwnerRole: "insurgent",
          itemResponseContext: { ...battle, trigger: "on_activated_use", triggerKey: "military:leaders_named" } },
          events, terminal: false, outcome: null };
      }
      return step(next, { type: "combat.declare", data: { ...battle, attack: true } }, chance);
    }
    case "combat.declare":
    case "military_combat": {
      if (data["pass"] === true) {
        return advancePhaseStep(state, chance, events);
      }
      const opposingRole: Role = state.activeTurnRole === "insurgent" ? "hegemony" : "insurgent";
      const declarer = state.activeDecisionKind === "combat.declare" ? state.activeDecisionOwnerRole : undefined;
      if (data["attack"] === false) {
        const declEnvId = state.orderedCombatEnvironId ?? data["environId"] as EnvironId | undefined;
        if (declEnvId === undefined) {
          return advancePhaseStep(state, chance, events);
        }
        if (state.resolvedCombatEnvironIds?.includes(declEnvId)) {
          return { state, events, terminal: false, outcome: null };
        }
        const alreadyPhasingDeclined =
          declarer === opposingRole || state.phasingDeclinedCombatEnvironIds?.includes(declEnvId) === true;
        if (!alreadyPhasingDeclined) {
          // Phasing side declined -> offer the non-phasing side an opportunity to attack (5068790368)
          const nextPhasingDeclined = [
            ...(state.phasingDeclinedCombatEnvironIds ?? []),
            declEnvId,
          ];
          events.push({
            kind: "combat.declined",
            data: { environId: declEnvId, role: state.activeTurnRole, opponentOffered: true },
          });
          return {
            state: {
              ...state,
              ...clearDecisionMetadata(state),
              obsSeq: state.obsSeq + 1,
              phasingDeclinedCombatEnvironIds: nextPhasingDeclined,
            } as S,
            events,
            terminal: false,
            outcome: null,
          };
        }
        // Non-phasing side also declined -> mark environ resolved
        const nextPhasingDeclined = (state.phasingDeclinedCombatEnvironIds ?? []).filter(
          (id) => id !== declEnvId,
        );
        const nextResolved = [...(state.resolvedCombatEnvironIds ?? []), declEnvId];
        events.push({
          kind: "combat.declined",
          data: { environId: declEnvId, role: opposingRole, opponentOffered: false },
        });
        return {
          state: {
            ...state,
            ...clearDecisionMetadata(state),
            obsSeq: state.obsSeq + 1,
            phasingDeclinedCombatEnvironIds: nextPhasingDeclined,
            resolvedCombatEnvironIds: nextResolved,
          } as S,
          events,
          terminal: false,
          outcome: null,
        };
      }
      const environId = state.orderedCombatEnvironId ?? data["environId"] as EnvironId | undefined;
      if (environId === undefined) {
        return { state, events, terminal: false, outcome: null };
      }
      if (!state.rebellion?.inCombat && state.resolvedCombatEnvironIds?.includes(environId)) {
        return { state, events, terminal: false, outcome: null };
      }
      const env = state.environs[environId];
      if (env === undefined) {
        return { state, events, terminal: false, outcome: null };
      }

      const insUnits: RulesUnitState[] = [];
      const hegUnits: RulesUnitState[] = [];
      for (const uid of env.unitIds) {
        const u = state.units[uid];
        if (u === undefined || (state.tier === "province" && u.unitClass === "specialist_ambush")) continue;
        if (u.role === "insurgent") insUnits.push(u);
        else hegUnits.push(u);
      }

      if (insUnits.length === 0 || hegUnits.length === 0) {
        return { state, events, terminal: false, outcome: null };
      }

      const wasPhasingDeclined =
        state.phasingDeclinedCombatEnvironIds?.includes(environId) === true;
      const explicitAttacker =
        data["attackerRole"] === "insurgent" || data["attackerRole"] === "hegemony"
          ? (data["attackerRole"] as Role)
          : undefined;
      const attackerRole: Role =
        declarer ?? explicitAttacker ?? (wasPhasingDeclined ? opposingRole : state.activeTurnRole);
      if (action.type === "combat.declare" && !("attackerLeaderId" in data) && !("defenderLeaderId" in data)) {
        const eligible = env.operatives.filter(op => !op.disabledThisPhase &&
          (op.lane === "mission_stack" || op.lane === "military_stack") &&
          (state.operativeStatsById?.[op.id]?.leadership ?? 0) >= 1);
        const first = eligible.find(op => op.role === attackerRole) ?? eligible[0];
        if (first) return { state: { ...state, ...clearDecisionMetadata(state),
          obsSeq: state.obsSeq + 1, hasActiveDecision: true, activeDecisionKind: "combat.nameLeader",
          activeDecisionOwnerRole: first.role, activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          leaderContext: { environId, side: first.role === attackerRole ? "attacker" : "defender" } },
          events, terminal: false, outcome: null };
      }
      const attackerUnits = attackerRole === "insurgent" ? insUnits : hegUnits;
      const defenderUnits = attackerRole === "insurgent" ? hegUnits : insUnits;

      const attackerStrength = Math.max(
        state.tier === "province" ? 0 : 1,
        attackerUnits.reduce((sum, u) => sum + Math.max(0, u.environCombat), 0),
      );
      const defenderStrength = Math.max(
        state.tier === "province" ? 0 : 1,
        defenderUnits.reduce((sum, u) => sum + Math.max(0, u.environCombat), 0),
      );

      if (!attackerStrength || !defenderStrength) return { state, events, terminal: false, outcome: null };

      // Compute best military-stack leader rating per role for CRT leadership & terrain checks (5068790372)
      const leaders: Partial<Record<Role, string>> = {};
      let insLeaderRating = 0;
      let hegLeaderRating = 0;
      for (const op of env.operatives) {
        if (op.lane !== "military_stack" || op.disabledThisPhase) continue;
        const named = data[op.role === attackerRole ? "attackerLeaderId" : "defenderLeaderId"];
        if (named !== undefined && named !== op.id) continue;
        const rating = state.operativeStatsById?.[op.id]?.leadership ?? 0;
        if (rating <= 0) continue;
        if (rating <= (op.role === "insurgent" ? insLeaderRating : hegLeaderRating)) continue;
        leaders[op.role] = op.id;
        if (op.role === "insurgent") insLeaderRating = rating;
        else hegLeaderRating = rating;
      }

      const profile = buildMilitaryCombatProfile({
        attackerRole,
        attackerStrength,
        defenderStrength,
        attackerLeaderRating: attackerRole === "insurgent" ? insLeaderRating : hegLeaderRating,
        defenderLeaderRating: attackerRole === "insurgent" ? hegLeaderRating : insLeaderRating,
        insurgentMatchesEnvironType: env.environType !== undefined &&
          insUnits.some(unit => unit.environAffinity === env.environType),
        environActionSection: env.actionSection ?? "urban",
        hegemonyHasLeader: hegLeaderRating > 0,
        ...(state.tier === "province" && { hegemonyHasElite: hegUnits.some(u => u.unitClass === "elite") }),
        isRebellionCombat: state.rebellion?.inCombat === true,
        insurgentHasLeader: insLeaderRating > 0,
      });

      const provinceCombat = state.tier === "province";
      const combatRoll = chance.resolve(makeDieRollNode(`combat_${environId}`, 6));
      const crtCell = lookupMilitaryCrtCell(
        profile.finalColumnIndex,
        combatRoll,
        state.tableOverrides, provinceCombat ? "province_strict" : "legacy",
      );
      const defenderRoll = provinceCombat ? chance.resolve(makeDieRollNode("combat_defender_" + environId, 6)) : combatRoll;
      const scale = provinceCombat ? provinceLossMultiplier(BigInt(attackerStrength) + BigInt(defenderStrength),
        state.variantFlags.largeBattleCasualtyScaling, !!data["determinedAssault"]) : 1;
      const defenderLossPoints = crtCell.defenderLoss * scale;
      const attackerLossPoints = (provinceCombat ? lookupMilitaryCrtCell(profile.finalColumnIndex, defenderRoll,
        state.tableOverrides, "province_strict") : crtCell).attackerLoss * scale;

      const nextUnits: Record<UnitId, RulesUnitState> = { ...state.units };
      const allocations = (["insurgent", "hegemony"] as const).flatMap(role => {
        const units = role === "insurgent" ? insUnits : hegUnits;
        const lossCeiling = role === attackerRole ? attackerLossPoints : defenderLossPoints;
        const eligibleUnitStrengths = Object.fromEntries(units.map(u => [u.id, u.environCombat]));
        const maxFeasibleRemoval = computeMaxFeasibleLossRemoval(Object.values(eligibleUnitStrengths), lossCeiling);
        return maxFeasibleRemoval ? [{ role, context: { context: "military_combat", environId,
          eligibleUnitIds: units.map(u => u.id), eligibleUnitStrengths, lossCeiling, maxFeasibleRemoval } }] : [];
      });

      // Expire temporary combat disclosure on surviving originally-concealed units (5068849386):
      // reconceal with a rotated handle unless `persistInspectedMobileVisibility && unit.mobile`.
      const nextSeq = state.obsSeq + 1;
      for (const u of [...insUnits, ...hegUnits]) {
        if (!u.revealed) {
          if (state.persistInspectedMobileVisibility === true && u.mobile) {
            nextUnits[u.id] = { ...u, revealed: true };
          } else {
            nextUnits[u.id] = {
              ...u,
              revealed: false,
              concealedHandle: `${u.concealedHandle ?? "c"}_r${nextSeq}`,
              concealedFirstObservedSeq: nextSeq,
            };
          }
        }
      }

      const nextEnvOps = env.operatives.map(op =>
        leaders[op.role] === op.id ? { ...op, actedThisTurn: true } : op);
      const nextEnv: RulesEnvironState = {
        ...env,
        operatives: nextEnvOps,
      };

      const nextEnvirons: RulesState["environs"] = {
        ...state.environs,
        [environId]: nextEnv,
      };
      const nextState = {
        ...state,
        ...clearDecisionMetadata(state),
        obsSeq: state.obsSeq + 1,
        units: nextUnits,
        environs: nextEnvirons,
        resolvedCombatEnvironIds: state.rebellion?.inCombat ? state.resolvedCombatEnvironIds ?? [] : [...(state.resolvedCombatEnvironIds ?? []), environId],
        ...(wasPhasingDeclined
          ? {
              phasingDeclinedCombatEnvironIds: (
                state.phasingDeclinedCombatEnvironIds ?? []
              ).filter((id) => id !== environId),
            }
          : {}),
      } as S;

      events.push({
        kind: "combat.resolved",
        data: {
          environId,
          attackerRole,
          columnKey: profile.finalColumnKey,
          combatRoll,
          ...(provinceCombat && { attackerRoll: combatRoll, defenderRoll }),
          attackerLossPoints,
          defenderLossPoints,
          pendingLossRoles: allocations.map(a => a.role),
        },
      });
      const [first, ...remaining] = allocations;
      if (first) return { state: { ...nextState, hasActiveDecision: true, activeDecisionKind: "loss.allocate",
        activeDecisionOwnerRole: first.role, activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        lossContext: first.context, pendingCombatLosses: { remaining, selected: [] } },
        events, terminal: false, outcome: null };
      return resumeBattle(nextState, nextEnv, state.activeDecisionOrdinal, chance, events);
    }

    case "turn.heal": {
      if (data["pass"] === true) {
        return advancePhaseStep(state, chance, events);
      }
      const medicId =
        typeof data["medicOperativeId"] === "string" ? data["medicOperativeId"] : undefined;
      const possessionId =
        typeof data["possessionId"] === "string" ? data["possessionId"] : undefined;

      let healerEnvId: EnvironId | null = null;
      let healerRole: Role | null = null;
      let healerLane: "mission_stack" | "military_stack" | null = null;
      let healerId: string | null = null;

      for (const [eid, env] of Object.entries(state.environs)) {
        for (const op of env.operatives) {
          if (
            op.role !== state.activeTurnRole ||
            (op.lane !== "mission_stack" && op.lane !== "military_stack")
          ) {
            continue;
          }
          if (
            (medicId !== undefined && op.id === medicId) ||
            (possessionId !== undefined && operable(state,possessionId) && op.ownedPossessionIds?.includes(possessionId))
          ) {
            healerEnvId = eid;
            healerRole = op.role;
            healerLane = op.lane;
            healerId = op.id;
            break;
          }
        }
        if (healerEnvId !== null) break;
      }

      let workingState: S = state;
      if (healerEnvId !== null && healerRole !== null && healerLane !== null && healerId !== null) {
        const env = state.environs[healerEnvId]!;
        const durability = possessionId === undefined ? undefined :
          state.possessions?.find(p => p.id === possessionId)?.modes.find(m => m.id === data["modeId"])?.durability;
        const use = durability && possessionId ? activateItem(state, possessionId, String(data["modeId"]), durability,
          chance, events, "healing") : { state, spent: false };
        const spent = use.spent;
        workingState = use.state;
        const healedIds: string[] = [];
        const nextOps = env.operatives.map((op) => {
          const heals = op.role === healerRole && op.lane === healerLane && op.wounds > 0;
          if (heals) healedIds.push(op.id);
          const healed = heals ? { ...op, wounds: 0 } : op;
          if (!spent || op.id !== healerId || !op.ownedPossessionIds) return healed;
          if (state.tier === "province") return stripPossession(healed, possessionId!);
          const ownedPossessionIds = op.ownedPossessionIds.filter(id => id !== possessionId);
          return { ...healed, ownedPossessionIds,
            possessionCount: op.possessionCount === null ? null : ownedPossessionIds.length };
        });
        if (spent || healedIds.length > 0) {
          workingState = {
            ...workingState,
            environs: {
              ...state.environs,
              [healerEnvId]: { ...env, operatives: nextOps },
            },
          } as S;
          events.push({
            kind: "turn.active_healing",
            data: { healerId, environId: healerEnvId, healedIds },
          });
        }
      }
      return advancePhaseStep(workingState, chance, events);
    }

    case "search.respond":
    case "search.declare":
    case "hq.sweep": {
      const responding = action.type === "search.respond";
      const declaration = action.type === "search.declare" && state.activeDecisionKind === "search.declare"
        ? state.searchResponseContext : null;
      let data: Readonly<Record<string, unknown>> = responding ? state.searchResponseContext ?? {} : action.data ?? {};
      if (declaration && typeof declaration["targetGroupId"] === "string" && Array.isArray(declaration["remainingSearchTypes"])) {
        if (data["pass"]) return finishMissionSearch({ ...state, obsSeq: state.obsSeq + 1 }, events);
        const types = declaration["remainingSearchTypes"];
        const searchType = data["searchType"];
        if (!types.includes(searchType)) return { state, events, terminal: false, outcome: null };
        const environId = String(declaration["environId"]);
        const targetGroupId = declaration["targetGroupId"];
        state = { ...state, searchResponseContext: null,
          pendingMissionSearch: { environId, targetGroupId, remainingSearchTypes: types.filter(t => t !== searchType) } };
        data = { ...data, environId, targetGroupId, searchingRole: state.activeDecisionOwnerRole };
      }
      if (data["pass"] === true) {
        const passEnvId = data["environId"] as EnvironId | undefined;
        if (passEnvId === undefined) {
          return advancePhaseStep(state, chance, events);
        }
        // Limit pass to the selected environ; advance out of search only if no other searchable environ remains (5068952585)
        const existingKeys = new Set<string>(state.resolvedSearchKeys ?? []);
        existingKeys.add(`${passEnvId}::operative`);
        existingKeys.add(`${passEnvId}::military`);
        if (action.type === "hq.sweep") {
          existingKeys.add(`${passEnvId}::hq_sweep::character`);
          existingKeys.add(`${passEnvId}::hq_sweep::military`);
        }
        const nextResolvedSearchKeys = [...existingKeys];

        const searchRole: Role =
          action.type === "hq.sweep"
            ? "hegemony"
            : ((data["searchingRole"] as Role | undefined) ??
                (state.activeTurnRole === "insurgent" ? "hegemony" : "insurgent"));

        let hasOtherSearchableEnviron = false;
        for (const [eid, e] of Object.entries(state.environs)) {
          if (eid === passEnvId) continue;
          const hasOwnMil = e.unitIds.some((uid) => state.units[uid]?.role === searchRole);
          const hasOwnOp = e.operatives.some(
            (o) =>
              o.role === searchRole &&
              (o.lane === "mission_stack" || o.lane === "military_stack") &&
              !o.disabledThisPhase,
          );
          if (!hasOwnMil && !hasOwnOp) continue;
          if (action.type === "hq.sweep") {
            if (
              (hasOwnOp && !existingKeys.has(`${eid}::hq_sweep::character`)) ||
              (hasOwnMil && !existingKeys.has(`${eid}::hq_sweep::military`))
            ) {
              hasOtherSearchableEnviron = true;
              break;
            }
          } else {
            const hasDetectedEnemy = e.operatives.some(
              (o) => o.role !== searchRole && o.detected && o.lane === "mission_stack",
            );
            if (
              hasDetectedEnemy &&
              ((hasOwnOp && !existingKeys.has(`${eid}::operative`)) ||
                (hasOwnMil && !existingKeys.has(`${eid}::military`)))
            ) {
              hasOtherSearchableEnviron = true;
              break;
            }
          }
        }

        events.push({ kind: "search.passed", data: { environId: passEnvId } });
        if (hasOtherSearchableEnviron) {
          return {
            state: {
              ...state,
              ...clearDecisionMetadata(state),
              obsSeq: state.obsSeq + 1,
              resolvedSearchKeys: nextResolvedSearchKeys,
            } as S,
            events,
            terminal: false,
            outcome: null,
          };
        }
        return advancePhaseStep(
          { ...state, resolvedSearchKeys: nextResolvedSearchKeys } as S,
          chance,
          events,
        );
      }
      const environId = data["environId"] as EnvironId | undefined;
      if (environId === undefined) {
        return { state, events, terminal: false, outcome: null };
      }
      const searchType =
        action.type === "hq.sweep"
          ? ((data["mode"] as string | undefined) ?? "military")
          : ((data["searchType"] as string | undefined) ?? "operative");
      const searchKey =
        action.type === "hq.sweep"
          ? `${environId}::hq_sweep::${searchType}`
          : typeof data["targetGroupId"] === "string" ? `${environId}::${searchType}::${data["targetGroupId"]}`
          : `${environId}::${searchType}`;
      if (state.resolvedSearchKeys?.includes(searchKey)) {
        return { state, events, terminal: false, outcome: null };
      }

      const env = state.environs[environId];
      const opposingRole: Role = state.activeTurnRole === "insurgent" ? "hegemony" : "insurgent";
      const explicitSearcherRole = responding
        ? ((state.activeDecisionOwnerRole ?? state.viewerRole) === "insurgent" ? "hegemony" : "insurgent")
        : data["searchingRole"] as Role | undefined;
      const hasDetectedOfActive =
        env !== undefined &&
        env.operatives.some(
          (o) => o.role === state.activeTurnRole && o.detected && o.lane === "mission_stack",
        );
      const searchingRole: Role =
        action.type === "hq.sweep"
          ? "hegemony"
          : (explicitSearcherRole ?? (hasDetectedOfActive ? opposingRole : state.activeTurnRole));

      if (action.type === "search.declare" && env) {
        if (searchType === "operative") {
          const detach = new Set(Array.isArray(data["detachOperativeIds"]) ? data["detachOperativeIds"] : []);
          const party = new Set(Array.isArray(data["searcherIds"]) ? data["searcherIds"] : []);
          const ops = env.operatives.map(op => {
            if (op.role !== searchingRole || state.consumedSearcherIds?.includes(op.id)) return op;
            if (detach.has(op.id) && op.lane === "military_stack") {
              return { ...op, lane: "mission_stack" as const, detected: true };
            }
            return party.has(op.id) && !op.disabledThisPhase ? { ...op, detected: true } : op;
          });
          state = { ...state, environs: { ...state.environs, [env.id]: { ...env,
            operatives: applyMissionStackContagion(ops, searchingRole) } } };
        }
        return { state: { ...state, obsSeq: state.obsSeq + 1, hasActiveDecision: true,
          activeDecisionOwnerRole: searchingRole === "insurgent" ? "hegemony" : "insurgent",
          activeDecisionKind: "search.respond", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          searchResponseContext: { ...data, environId, searchType } }, events, terminal: false, outcome: null };
      }

      // Compute searchValue & hidingValue via shared Search Table (5068566663)
      // Restrict operative search strength, auto-detection, and combat strictly to selected searcherIds (5068790370)
      const isMilitarySearch = searchType === "military";
      const selectedSearcherIds =
        !isMilitarySearch && Array.isArray(data["searcherIds"])
          ? new Set<string>(
              data["searcherIds"].filter((id): id is string => typeof id === "string"),
            )
          : null;
      let computedSearchValue: number;
      if (typeof data["searchValue"] === "number") {
        computedSearchValue = data["searchValue"];
      } else if (env === undefined) {
        computedSearchValue = 1;
      } else if (isMilitarySearch) {
        let milSum = 0;
        for (const uid of env.unitIds) {
          const u = state.units[uid];
          if (u !== undefined && u.role === searchingRole) {
            milSum += Math.max(0, u.environCombat);
          }
        }
        if (state.tier === "province") {
          const units = env.unitIds.map(id => state.units[id]!).filter(u => u.role === searchingRole);
          const ordinary = units.filter(u => u.unitClass !== "specialist_ambush");
          milSum = ordinary.length ? ordinary.reduce((sum,u) => sum + u.environCombat,0) : units.length;
        }
        // 5069412722: Include selected leader's leadership rating in military search strength
        const leaderId = typeof data["leaderId"] === "string" ? data["leaderId"] : null;
        if (leaderId !== null) {
          const leaderOp = env.operatives.find(
            (o) =>
              o.id === leaderId &&
              o.role === searchingRole &&
              (o.lane === "mission_stack" || o.lane === "military_stack") &&
              !o.disabledThisPhase,
          );
          if (leaderOp !== undefined) {
            const leadership = state.operativeStatsById?.[leaderOp.id]?.leadership ?? 0;
            if (leadership >= 1) {
              milSum += leadership;
            }
          }
        }
        computedSearchValue = milSum + (action.type === "hq.sweep" ? env.searchModifier ?? 0 : 0);
      } else {
        let opSum = 0;
        for (const op of env.operatives) {
          if (
            op.role === searchingRole &&
            (op.lane === "mission_stack" || op.lane === "military_stack") &&
            !op.disabledThisPhase &&
            (selectedSearcherIds === null || selectedSearcherIds.has(op.id))
          ) {
            opSum += state.operativeIntelligenceById?.[op.id] ?? 1;
          }
        }
        computedSearchValue = opSum + (action.type === "hq.sweep" ? env.searchModifier ?? 0 : 0);
      }

      if (state.tier === "province" && env && responding) {
        const activation = activateDeclarations(state, idsOf(state.searchResponseContext?.["declaredItemIds"]),
          "on_search_attempt", chance, events);
        state = activation.state;
        for (const { mode } of activation.selectedModes) for (const e of mode.effects) {
          if (e.kind === "modify_stat" && (e.stat === "intelligence" || e.stat === "search")) computedSearchValue += e.delta;
        }
      }
      const group = env?.missionGroups.find(g => g.id === data["targetGroupId"]);
      const hidingOps = state.environs[environId]?.operatives.filter(op => op.role !== searchingRole && op.lane === "mission_stack" &&
        (!group?.memberIds || group.memberIds.includes(op.id))) ?? [];
      let hidingBonus = 0;
      let forceIntelligence = 0;
      const ownerIntelligence = new Map<string, number>();
      const spentItems = new Set<string>();
      const declared = responding ? action.data?.["declaredItemIds"] : undefined;
      let declaredItemIds = Array.isArray(declared) ? [...new Set(declared.filter((id): id is string =>
        typeof id === "string" && operable(state,id) && hidingOps.some(op => !op.disabledThisPhase && op.ownedPossessionIds?.includes(id))))] : [];
      if (state.tier === "province") declaredItemIds = (state.possessions ?? []).map(item => item.id).filter(id => declaredItemIds.includes(id));
      for (const id of declaredItemIds) {
        const def = state.possessions?.find(p => p.id === id);
        for (const mode of def?.modes ?? []) {
          if (mode.trigger !== "on_search_attempt" && mode.trigger !== "passive") continue;
          for (const effect of mode.effects) {
            if (effect.kind === "modify_stat" && (effect.stat === "intelligence" || effect.stat === "hiding") &&
                (!effect.searcherKinds || effect.searcherKinds.includes(isMilitarySearch ? "military" : "operative"))) {
              if (effect.stat === "hiding") hidingBonus += effect.delta;
              else if (effect.appliesTo === "owner_force") forceIntelligence += effect.delta;
              else {
                const owner = hidingOps.find(op => op.ownedPossessionIds?.includes(id))!;
                ownerIntelligence.set(owner.id, (ownerIntelligence.get(owner.id) ?? 0) + effect.delta);
              }
            }
          }
        }
        const mode = def?.modes.find(m => m.trigger === "on_search_attempt");
        const durability = mode?.durability;
        if (mode && durability) {
          const use = activateItem(state, id, mode.id, durability, chance, events, "search");
          state = use.state;
          if (use.spent) spentItems.add(id);
        }
      }
      let computedHidingValue: number;
      if (typeof data["hidingValue"] === "number") {
        computedHidingValue = data["hidingValue"];
      } else if (action.type === "hq.sweep") {
        computedHidingValue = (env?.hidingCapacity ?? 2) + 2;
      } else if (env !== undefined) {
        // 5069363208: Match buildSearchProfile() exact formula:
        // max(hider.intelligence) + environ.size - hidingOperativeCount
        let maxIntelligence = 0;
        for (const op of hidingOps) {
          const base = state.operativeStatsById?.[op.id]?.intelligence ?? state.operativeIntelligenceById?.[op.id] ?? 1;
          const effInt = getEffectiveOperativeStat({ wounds: op.wounds, activeModifiers: op.statModifiers ?? [] },
            base, "intelligence", { searcherKind: isMilitarySearch ? "military" : "operative" }) +
            (ownerIntelligence.get(op.id) ?? 0) + forceIntelligence;
          if (effInt > maxIntelligence) {
            maxIntelligence = effInt;
          }
        }
        const environSize = env.size ?? env.hidingCapacity ?? 1;
        computedHidingValue = maxIntelligence + environSize - hidingOps.length;
      } else {
        computedHidingValue = 1;
      }

      computedHidingValue += hidingBonus;
      const searchCell = lookupSearchCell(
        computedSearchValue,
        computedHidingValue,
        state.tableOverrides,
      );
      const die = searchCell.consumesRng
        ? chance.resolve(makeDieRollNode(`search_${environId}`, 6))
        : undefined;
      const { found } = resolveSearchCheck(searchCell, die);
      const nextResolvedSearchKeys = [...(state.resolvedSearchKeys ?? []), searchKey];

      if (action.type === "hq.sweep") {
        if (
          found &&
          state.hq.mode === "relocatable_extension" &&
          state.hq.locationEnvironId === environId
        ) {
          const nextFacts = appendHqConfirmedFact(state, environId, state.hq.locationPlanetId);
          const nextState = {
            ...state,
            ...clearDecisionMetadata(state),
            obsSeq: state.obsSeq + 1,
            hq: {
              ...state.hq,
              hqRevealed: true,
              immutableFacts: nextFacts,
            },
            resolvedSearchKeys: nextResolvedSearchKeys,
          } as S;
          events.push({
            kind: "hq.swept",
            data: { environId, searchValue: computedSearchValue, hidingValue: computedHidingValue, ...(die !== undefined ? { die } : {}), found: true },
          });
          return { state: nextState, events, terminal: false, outcome: null };
        }
        const nextState = {
          ...state,
          ...clearDecisionMetadata(state),
          obsSeq: state.obsSeq + 1,
          resolvedSearchKeys: nextResolvedSearchKeys,
        } as S;
        events.push({
          kind: "search.resolved",
          data: { environId, searchValue: computedSearchValue, hidingValue: computedHidingValue, ...(die !== undefined ? { die } : {}), found },
        });
        return { state: nextState, events, terminal: false, outcome: null };
      }

      // Ordinary search (`search.declare`): apply searcher visibility costs and resolve
      // operative-combat consequences on success (wound / capture / elimination).
      if (env === undefined) {
        const nextState = {
          ...state,
          ...clearDecisionMetadata(state),
          obsSeq: state.obsSeq + 1,
          resolvedSearchKeys: nextResolvedSearchKeys,
        } as S;
        events.push({
          kind: "search.resolved",
          data: { environId, searchValue: computedSearchValue, hidingValue: computedHidingValue, ...(die !== undefined ? { die } : {}), found },
        });
        return { state: nextState, events, terminal: false, outcome: null };
      }

      let nextUnits = state.units;
      let nextOps = state.tier === "province" ? state.environs[env.id]!.operatives : env.operatives;
      if (spentItems.size) nextOps = nextOps.map(op => {
        if (!op.ownedPossessionIds?.some(id => spentItems.has(id))) return op;
        if (state.tier === "province") return [...spentItems].reduce((o,id) => o.ownedPossessionIds?.includes(id) ? stripPossession(o,id) : o,op);
        const ownedPossessionIds = op.ownedPossessionIds.filter(id => !spentItems.has(id));
        return { ...op, ownedPossessionIds, possessionCount: op.possessionCount === null ? null : ownedPossessionIds.length };
      });


      // Apply searcher visibility costs
      if (isMilitarySearch) {
        let unitsChanged = false;
        const unitCopy: Record<UnitId, RulesUnitState> = { ...state.units };
        for (const uid of env.unitIds) {
          const u = unitCopy[uid];
          if (u !== undefined && u.role === searchingRole && !u.revealed) {
            // End-of-search grants expire before the next decision.
            unitCopy[uid] = u.mobile && (state.persistInspectedMobileVisibility || state.variantFlags.keepMobileRevealed)
              ? { ...u, revealed: true }
              : { ...u, concealedHandle: (u.concealedHandle ?? "c") + "_r" + (state.obsSeq + 1),
                  concealedFirstObservedSeq: state.obsSeq + 1 };
            unitsChanged = true;
          }
        }
        if (unitsChanged) nextUnits = unitCopy;
      } else {
        let opsChanged = false;
        const detectedOps = nextOps.map((op) => {
          if (
            op.role === searchingRole &&
            !op.detected &&
            (op.lane === "mission_stack" || op.lane === "military_stack") &&
            (selectedSearcherIds === null || selectedSearcherIds.has(op.id))
          ) {
            opsChanged = true;
            return { ...op, detected: true };
          }
          return op;
        });
        if (opsChanged) nextOps = detectedOps;
      }

      const defenderIds = hidingOps.filter(op => group || op.detected).map(op => op.id);
      const nextEnvirons =
        nextOps !== env.operatives
          ? { ...state.environs, [environId]: { ...env, operatives: nextOps } }
          : state.environs;

      const nextState = {
        ...state,
        ...clearDecisionMetadata(state),
        obsSeq: state.obsSeq + 1,
        units: nextUnits,
        environs: nextEnvirons,
        resolvedSearchKeys: nextResolvedSearchKeys,
        ...(responding && { searchResponseContext: null, consumedSearcherIds: [
          ...(state.consumedSearcherIds ?? []),
          ...env.operatives.filter(op => op.role === searchingRole && !op.disabledThisPhase &&
            (op.lane === "mission_stack" || op.lane === "military_stack") &&
            (isMilitarySearch ? op.id === data["leaderId"] : !selectedSearcherIds || selectedSearcherIds.has(op.id))
          ).map(op => op.id),
        ] }),
        ...(found && defenderIds.length > 0 && {
          hasActiveDecision: true, activeDecisionKind: "opcombat.engage", activeDecisionOwnerRole: searchingRole,
          activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          operativeCombatContext: {
            ...(group && { groupId: group.id }), environId, source: isMilitarySearch ? "squad" : "operatives", round: 1, passAllowed: true,
            allowedModes: isMilitarySearch ? ["firefight"] : ["hand_to_hand", "firefight"],
            attackerIds: isMilitarySearch ? env.unitIds.filter(id => state.units[id]?.role === searchingRole) :
              nextOps.filter(op => op.role === searchingRole && !op.disabledThisPhase &&
                (op.lane === "mission_stack" || op.lane === "military_stack") &&
                (!selectedSearcherIds || selectedSearcherIds.has(op.id))).map(op => op.id),
            defenderIds,
            ...(state.tier !== "province" && { declaredDefenderItemIds: declaredItemIds }),
          },
        }),
      } as S;
      events.push({
        kind: "search.resolved",
        data: {
          environId,
          searchValue: computedSearchValue,
          hidingValue: computedHidingValue,
          ...(die !== undefined ? { die } : {}),
          found,
        },
      });
      if (responding && (state.pendingMissionSearch || (group && state.pendingMissionCard)) && !nextState.hasActiveDecision) {
        return finishMissionSearch(nextState, events);
      }
      return { state: nextState, events, terminal: false, outcome: null };
    }

    case "hq.initiateRelocation": {
      if (data["pass"] === true) {
        return advancePhaseStep(state, chance, events);
      }
      const dstEnvId = data["destinationEnvironId"] as EnvironId | undefined;
      const dstPlanetId =
        (data["destinationPlanetId"] as PlanetId | undefined) ??
        (dstEnvId !== undefined ? state.environs[dstEnvId]?.planetId : undefined);
      if (
        dstEnvId === undefined ||
        dstPlanetId === undefined ||
        state.environs[dstEnvId]?.isHqEligible === false ||
        state.hq.mode !== "relocatable_extension" ||
        state.hq.destroyed
      ) {
        return { state, events, terminal: false, outcome: null };
      }

      const cost = state.tier === "galactic" ? 4 : 2;
      const cooldown = state.tier === "galactic" ? 8 : 4;
      const departureDetected = chance.resolve(makeBernoulliNode(`hq_dep_${dstEnvId}`, 0.25));
      const nextFacts = departureDetected
        ? appendHqTransportFact(
            state.hq.immutableFacts,
            state,
            "detected_transport_departure",
            state.hq.locationPlanetId,
          )
        : state.hq.immutableFacts;

      const nextState = {
        ...state,
        obsSeq: state.obsSeq + 1,
        hq: {
          ...state.hq,
          inTransitDestinationEnvironId: dstEnvId,
          inTransitDestinationPlanetId: dstPlanetId,
          departureDetected,
          cooldownRemainingPlayerTurns: cooldown,
          insurgentPrivateBalance: Math.max(0, state.hq.insurgentPrivateBalance - cost),
          immutableFacts: nextFacts,
        },
      } as S;

      events.push({
        kind: "hq.relocation_initiated",
        data: { departureDetected },
      });
      return { state: nextState, events, terminal: false, outcome: null };
    }

    case "galactic.declareTaxation": {
      if (state.turn <= 1 || state.taxationResolvedThisTurn === true) {
        return { state, events, terminal: false, outcome: null };
      }

      const defaultRate = (data["taxRate"] as TaxRateChoice | undefined) ?? "reduced";
      const ratesByPlanetId =
        data["ratesByPlanetId"] !== null && typeof data["ratesByPlanetId"] === "object"
          ? (data["ratesByPlanetId"] as Readonly<Record<string, TaxRateChoice>>)
          : undefined;
      const requestedProvinceId =
        typeof data["provinceId"] === "string" ? data["provinceId"] : undefined;

      // Check Central Government Seat loss across all planets
      const allPlanets = state.planetOrder
        .map((pid) => state.planets[pid])
        .filter((p): p is NonNullable<typeof p> => p !== undefined);
      const centralSeats = allPlanets.filter((p) => p.isCentralGovernmentSeat === true);
      const centralSeatLost =
        centralSeats.length > 0 &&
        centralSeats.some(
          (p) => p.controlState === "destroyed" || p.actualController !== "hegemony",
        );

      // Select target planets (matching requested province, or all active planets if ungrouped)
      const targetPlanets =
        requestedProvinceId !== undefined
          ? allPlanets.filter((p) => p.provinceId === requestedProvinceId)
          : allPlanets;

      // Check Provincial Capital loss in target province
      const provCapitals = targetPlanets.filter((p) => p.isProvincialCapital === true);
      const provincialCapitalLost =
        provCapitals.length > 0 &&
        provCapitals.some(
          (p) => p.controlState === "destroyed" || p.actualController !== "hegemony",
        );

      let totalCollected = 0;
      let taxedEnvirons: Record<EnvironId, RulesEnvironState> | undefined;
      let nextPlanets: Record<PlanetId, RulesState["planets"][PlanetId]> | null = null;

      if (!provincialCapitalLost) {
        for (const planet of targetPlanets) {
          const rate = ratesByPlanetId?.[planet.id] ?? defaultRate;
          const breakdown = computePlanetTaxation(
            {
              planetId: planet.id,
              taxValue: planet.taxValue ?? 2,
              loyalty: (planet.loyalty ?? 0) as LoyaltyLevel,
              controlState: normalizePlanetControlState(planet.controlState),
              isDestroyed: planet.controlState === "destroyed",
            },
            rate,
            centralSeatLost,
          );
          totalCollected += breakdown.collectedTax;
          if (planet.loyalty !== null && breakdown.loyaltyAfter !== planet.loyalty) {
            if (nextPlanets === null) {
              nextPlanets = { ...state.planets };
            }
            nextPlanets[planet.id] = {
              ...planet,
              loyalty: breakdown.loyaltyAfter,
            };
            if (breakdown.loyaltyAfter <= -1 || isLoyaltyLocked(normalizePlanetControlState(planet.controlState)) ||
                planet.controlState === "destroyed") {
              for (const eid of planet.environIds) {
                const env = state.environs[eid];
                if (!env?.hasInsurgentCamp) continue;
                taxedEnvirons ??= { ...state.environs };
                taxedEnvirons[eid] = { ...env, hasInsurgentCamp: false };
              }
            }
          }
        }
      }

      const nextHegResources = Math.min(
        HEGEMONY_DEFAULT_RESOURCE_CAP,
        state.economy.resourcesByRole.hegemony + totalCollected,
      );
      const nextState = {
        ...state,
        ...clearDecisionMetadata(state),
        obsSeq: state.obsSeq + 1,
        planets: nextPlanets ?? state.planets,
        economy: {
          ...state.economy,
          resourcesByRole: {
            ...state.economy.resourcesByRole,
            hegemony: nextHegResources,
          },
        },
        environs: taxedEnvirons ?? state.environs,
        taxationResolvedThisTurn: true,
      } as S;
      events.push({
        kind: "galactic.taxation",
        data: { taxRate: defaultRate, gain: totalCollected, provincialCapitalLost, centralSeatLost },
      });
      return { state: nextState, events, terminal: false, outcome: null };
    }

    case "missions.rearrange": {
      const items = new Map(Object.entries(data["possessionAssignments"] ?? {}));
      const ships = new Map(Object.entries(data["transportAssignments"] ?? {}));
      const environs = { ...state.environs };
      const role = state.activeTurnRole;
      const profile = state.possessionClassification ?? "faq";
      let valid = role !== "hegemony" || items.size === 0;
      // Resolve the complete map before checking limits so swaps remain legal.
      for (const env of Object.values(environs)) {
        const party = env.operatives.filter(op => op.role === role &&
          (op.lane === "mission_stack" || op.lane === "military_stack"));
        const owned = party.flatMap(op => (op.ownedPossessionIds ?? []).map(id => ({ id, owner: items.get(id) ?? op.id })));
        const fleet = party.flatMap(op => op.transportId ? [{ id: op.transportId,
          owner: ships.get(op.transportId) ?? op.id, damaged: !!op.transportDamaged }] : []);
        if (!owned.some(p => items.has(p.id)) && !fleet.some(t => ships.has(t.id))) continue;
        for (const asset of [...owned, ...fleet]) {
          if (!party.some(op => op.id === asset.owner)) valid = false;
        }
        for (const ship of fleet) {
          const pilot = state.transports?.find(t => t.id === ship.id)?.exclusivePilotId;
          if (pilot && pilot !== ship.owner) valid = false;
          ships.delete(ship.id);
        }
        for (const item of owned) items.delete(item.id);
        const operatives = env.operatives.map(op => {
          if (!party.includes(op)) return op;
          const ids = owned.filter(p => p.owner === op.id).map(p => p.id);
          const classes = ids.map(id => state.possessions?.find(p => p.id === id)?.classificationByProfile[profile]);
          if (classes.some(c => c && c.maxPerOperative !== null &&
              classes.filter(other => other?.kind === c.kind).length > c.maxPerOperative)) valid = false;
          const assigned = fleet.filter(t => t.owner === op.id);
          if (assigned.length > 1) valid = false;
          return { ...op, ownedPossessionIds: ids, possessionCount: ids.length,
            transportId: assigned[0]?.id ?? null, transportDamaged: !!assigned[0]?.damaged };
        });
        environs[env.id] = { ...env, operatives };
      }
      if (valid && !items.size && !ships.size) state = { ...state, environs };
      const areas = Object.values(state.environs);
      const eligibleEnvironIds = role === "insurgent" ? areas.filter(e => e.hasInsurgentCamp &&
        e.unitIds.some(id => state.units[id]?.role === "hegemony")).map(e => e.id).sort() : [];
      const sweep = eligibleEnvironIds.length > 0;
      if (!sweep && !areas.some(e => (role === "insurgent" && e.hasInsurgentCamp && state.turn >= (e.campUsableTurn ?? 0)) ||
          e.operatives.some(o => o.role === role && o.lane === "mission_stack" && !o.disabledThisPhase))) {
        return advancePhaseStep(state, chance, events);
      }
      return { state: { ...state, obsSeq: state.obsSeq + 1, hasActiveDecision: true,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        activeDecisionKind: sweep ? "camp.sweep" : "missions.assign",
        activeDecisionOwnerRole: sweep ? "hegemony" : role,
        campSweepContext: sweep ? { eligibleEnvironIds } : null }, events, terminal: false, outcome: null };
    }
    case "camp.sweep": {
      const offered = state.campSweepContext?.["eligibleEnvironIds"];
      const eligible = Array.isArray(offered) ? offered.filter((id): id is string => typeof id === "string")
        : Object.values(state.environs).filter(e => e.hasInsurgentCamp &&
          e.unitIds.some(id => state.units[id]?.role === "hegemony")).map(e => e.id);
      const id = data["environId"];
      const pass = data["pass"] === true || id === undefined;
      const units = { ...state.units };
      const environs = { ...state.environs };
      if (!pass) {
        const env = typeof id === "string" && eligible.includes(id) ? environs[id] : undefined;
        if (!env?.hasInsurgentCamp) return { state, events, terminal: false, outcome: null };
        const selected = new Set(Array.isArray(data["revealedUnitIds"]) ? data["revealedUnitIds"] : []);
        let revealedStrength = 0;
        for (const uid of env.unitIds) {
          const unit = units[uid];
          if (unit?.role !== "hegemony" || !selected.has(uid)) continue;
          revealedStrength += unit.environCombat;
          units[uid] = { ...unit, revealedThroughTurn: state.turn };
        }
        const threshold = (env.size ?? 1) + 3;
        const campRemoved = revealedStrength >= threshold;
        if (campRemoved) environs[env.id] = { ...env, hasInsurgentCamp: false };
        events.push({ kind: "camp.sweep_resolved", data: { environId: env.id, revealedStrength, threshold, campRemoved } });
      }
      const remaining = pass ? [] : eligible.filter(eid => eid !== id);
      return { state: { ...state, units, environs, obsSeq: state.obsSeq + 1, hasActiveDecision: true,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        activeDecisionOwnerRole: remaining.length ? "hegemony" : state.activeTurnRole,
        activeDecisionKind: remaining.length ? "camp.sweep" : "missions.assign",
        campSweepContext: remaining.length ? { eligibleEnvironIds: remaining } : null },
        events, terminal: false, outcome: null };
    }

    case "missions.assign": {
      const environs = { ...state.environs };
      const role = state.activeTurnRole;
      const assignments = Array.isArray(data["assignments"]) ? data["assignments"] : [data];
      for (const assignment of assignments) {
        const selected = state.tier === "province" ? state.province?.missionSelectionContinuation?.selectedEnvironId : null;
        const env = environs[assignment?.environId ?? selected];
        if (selected && env?.id !== selected) continue;
        if (!env || typeof assignment.missionCode !== "string") continue;
        const { missionCode } = assignment;
        if (state.missionDefsByKey && !state.missionDefsByKey[role + ":" + missionCode]) continue;
        const active = env.missionGroups.filter(g => g.role === role && !g.aborted);
        if (active.some(g => g.missionCode === missionCode)) continue;
        const isCamp = assignment.isCamp === true;
        if (isCamp && (role !== "insurgent" || !env.hasInsurgentCamp || state.turn < (env.campUsableTurn ?? 0) || active.some(g => g.isCamp))) continue;
        const memberIds = isCamp ? [] : env.operatives.filter(op =>
          op.role === role && op.lane === "mission_stack" && !op.disabledThisPhase &&
          (assignment.memberIds === undefined || assignment.memberIds.includes(op.id)) &&
          !active.some(g => g.memberIds.includes(op.id))).map(op => op.id);
        if (!isCamp && !memberIds.length && !(state.tier === "province" && assignment.sovereignIds?.length)) continue;
        const target = missionCode === "A" ? env.operatives.find(op =>
          op.role !== role && (op.lane === "military_stack" || (op.lane === "mission_stack" && op.detected)) &&
          (assignment.targetOperativeId == null || assignment.targetOperativeId === op.id)) : undefined;
        if (missionCode === "A" && !target) continue;
        const declared = assignment.declaredPossessionIds ?? assignment.declaredItemIds;
        const declaredPossessionIds = Array.isArray(declared) ? [...new Set(declared.filter(id => operable(state,id) &&
          env.operatives.some(op => memberIds.includes(op.id) && op.ownedPossessionIds?.includes(id))))] : [];
        const def = state.missionDefsByKey?.[role + ":" + missionCode];
        const missionDefId = assignment.missionDefId ?? (def && "id" in def ? def.id : undefined);
        const group = {
          ...(state.tier === "province" && { creationRank: env.missionGroups.length + 1,
            ...(assignment.sovereignIds && { sovereignIds: assignment.sovereignIds }),
            ...(missionDefId && { missionDefId }) }),
          ...(declaredPossessionIds.length && { declaredPossessionIds }),
          ...(target && { targetOperativeId: target.id }),
          id: ["sim", state.obsSeq, role, env.id, missionCode].join("_"),
          role, environId: env.id, missionCode, memberIds, isCamp,
          accumulatedLetters: 0, aborted: false,
        };
        environs[env.id] = { ...env, missionGroups: [...env.missionGroups, group],
          ...(state.tier === "province" && { operatives: env.operatives.map(o =>
            memberIds.includes(o.id) ? { ...o, actedThisTurn: true } : o) }) };
        events.push({ kind: "missions.assigned", data: { groupId: group.id, environId: env.id } });
      }
      const assignedSovereigns = state.tier === "province" ? new Set(assignments.flatMap(a => idsOf(a?.sovereignIds))) : null;
      const assigned = { ...state, environs, ...(assignedSovereigns?.size && state.province && {
        province: { ...state.province, sovereigns: state.province.sovereigns.map(s => assignedSovereigns.has(s.sovereignId)
          ? { ...s, performedActiveActionThisTurn: true } : s) } }) } as S;
      const selection = state.province?.missionSelectionContinuation;
      if (state.tier === "province" && state.province && selection?.selectedEnvironId) {
        const id = selection.selectedEnvironId;
        const area = environs[id]!;
        if (!area.missionGroups.some(g => g.role === role && !g.aborted)) {
          if (assignments.length && !data["pass"] && (selection.assignRetryCount ?? 0) < 3) return { state: { ...state, obsSeq: state.obsSeq + 1,
            province: { ...state.province, missionSelectionContinuation: { ...selection,
              assignRetryCount: (selection.assignRetryCount ?? 0) + 1 } } }, events, terminal: false, outcome: null };
          return resumeProvinceMissions({ ...assigned, ...clearDecisionMetadata(state), obsSeq: state.obsSeq + 1,
            province: { ...state.province, missionSelectionContinuation: { ...selection,
              completedEnvironIds: [...(selection.completedEnvironIds ?? []), id] } } }, chance, events);
        }
        return beginProvinceDraw(assigned, area, events);
      }
      if (!Object.values(environs).some(env => env.missionGroups.some(g => g.role === role && !g.aborted))) {
        return advancePhaseStep(assigned, chance, events);
      }
      return {
        state: { ...assigned, ...clearDecisionMetadata(state), obsSeq: state.obsSeq + 1 },
        events, terminal: false, outcome: null,
      };
    }

    case "missions.chooseEnviron": {
      const id = data["environId"];
      const env = typeof id === "string" ? state.environs[id] : undefined;
      if (state.tier === "province" && data["pass"] && !state.missionDraw) return advancePhaseStep(state, chance, events);
      if (state.tier === "province" && state.province && env && !state.missionDraw) {
        const selection = state.province.missionSelectionContinuation;
        const allowed = selection?.eligibleEnvironIds ?? selection?.remainingEnvironIds;
        if ((selection?.stage !== "resolve_existing" && selection?.completedEnvironIds?.includes(env.id)) ||
            (allowed?.length && !allowed.includes(env.id)))
          return { state, events, terminal: false, outcome: null };
        if (env.missionGroups.some(g => g.role === state.activeTurnRole && !g.aborted))
          return beginProvinceDraw(state, env, events);
        if (selection?.stage === "resolve_existing") return { state, events, terminal: false, outcome: null };
        return { state: { ...state, obsSeq: state.obsSeq + 1, hasActiveDecision: true,
          activeDecisionOwnerRole: state.activeTurnRole, activeDecisionKind: "missions.assign",
          activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          province: { ...state.province, missionSelectionContinuation: { ...selection, stage: "assign_environ",
            selectedEnvironId: env.id, assignRetryCount: 0 } } }, events, terminal: false, outcome: null };
      }
      if (state.missionDraw || !env?.missionGroups.some(g => g.role === state.activeTurnRole && !g.aborted)) {
        return { state, events, terminal: false, outcome: null };
      }
      const missionDraw = { environId: env.id, drawCount: 0, drawLimit: env.size ?? 1 };
      events.push({ kind: "missions.environChosen", data: missionDraw });
      return {
        state: {
          ...state, obsSeq: state.obsSeq + 1, missionDraw,
          hasActiveDecision: true, activeDecisionOwnerRole: state.activeTurnRole,
          activeDecisionKind: "missions.drawOrStop", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        } as S,
        events, terminal: false, outcome: null,
      };
    }

    case "missions.chooseTarget": {
      const context = state.optionContext;
      if (state.tier === "province" && state.pendingEffectChoice?.unitEffect) {
        const pending = state.pendingEffectChoice;
        const outcome = pending.stage === "outcome";
        const prior = outcome ? { ...state, pendingEffectChoice: { ...pending, remaining: [] } } : state;
        const next = resumeProvinceUnitTargets<S>(prior, data, chance, events, step);
        if (next === prior) return { state, events, terminal: false, outcome: null };
        if (next.hasActiveDecision) return { state: { ...next, obsSeq: state.obsSeq + 1 }, events, terminal: false, outcome: null };
        const resumed = outcome ? step<S>({ ...next, pendingEffectChoice: pending, optionContext: context },
          { type: "missions.drawOrStop", data: { decision: "letters", environId: context?.["environId"] } }, chance)
          : step(next, { type: "missions.drawOrStop", data: { environId: context?.["environId"],
            decision: state.pendingMissionCard ? "letters" : "stop" } }, chance);
        return { ...resumed, events: [...events, ...resumed.events] };
      }
      const id = data["targetId"];
      const eligible = context?.["eligibleTargetIds"];
      const env = state.environs[String(context?.["environId"])];
      if (env && Array.isArray(eligible) && context?.["targetKind"] === "operative" && state.pendingEffectChoice) {
        const ids = Array.isArray(data["operativeIds"]) ? data["operativeIds"] : [id];
        if (ids.length !== (context["requiredCount"] ?? 1) || new Set(ids).size !== ids.length ||
            !ids.every(uid => typeof uid === "string" && eligible.includes(uid))) {
          return { state, events, terminal: false, outcome: null };
        }
        return resumeEffects(state, env.id, state.pendingEffectChoice, state.pendingEffectChoice.remaining, ids);
      }
      if (env && Array.isArray(eligible) && context?.["targetKind"] === "prisoner") {
        const ids = Array.isArray(data["operativeIds"]) ? data["operativeIds"] : [id];
        if (ids.length !== context["requiredCount"] || new Set(ids).size !== ids.length ||
            !ids.every(uid => eligible.includes(uid) && env.operatives.some(op =>
              op.id === uid && op.role === state.activeTurnRole && op.lane === "prisoner"))) {
          return { state, events, terminal: false, outcome: null };
        }
        const detected = env.operatives.some(op => op.role === state.activeTurnRole && op.lane === "mission_stack" && op.detected);
        const continuation = state.pendingEffectChoice?.stage === "outcome" ? state.pendingEffectChoice : null;
        const area = { ...env, missionGroups: continuation ? env.missionGroups :
          env.missionGroups.filter(g => g.id !== context["groupId"]),
          operatives: env.operatives.map(op => ids.includes(op.id)
            ? { ...op, lane: "mission_stack" as const, guardedById: null, detected } : op) };
        events.push({ kind: "prisoners.freed", data: { environId: env.id, operativeIds: ids } });
        const resumed = step<S>({ ...state, ...clearDecisionMetadata(state), optionContext: continuation ? context : null,
          environs: { ...state.environs, [env.id]: area } }, { type: "missions.drawOrStop",
          data: { decision: "letters", environId: env.id, remainingGroupIds: context["remainingGroupIds"] ?? [] } }, chance);
        return { ...resumed, events: [...events, ...resumed.events] };
      }
      if (!env || typeof id !== "string" || !Array.isArray(eligible) || !eligible.includes(id) ||
          !state.units[id] || state.units[id]?.role === state.activeTurnRole) {
        return { state, events, terminal: false, outcome: null };
      }
      const groupId = context?.["groupId"];
      const removed = step<S>({ ...state, optionContext: null, environs: { ...state.environs,
        [env.id]: { ...env, missionGroups: env.missionGroups.filter(g => g.id !== groupId) } } },
        { type: "loss.allocate", data: { unitIds: [id] } }, chance);
      if (removed.terminal) return removed;
      const continuation = state.pendingEffectChoice;
      if (continuation && continuation.stage !== "outcome") {
        events.push(...removed.events);
        return resumeEffects(removed.state, env.id, continuation, continuation.remaining);
      }
      const resumed = step<S>(removed.state, { type: "missions.drawOrStop", data: {
        environId: env.id, decision: "letters",
        remainingGroupIds: context?.["remainingGroupIds"] ?? (groupId ? [] : undefined),
      } }, chance);
      return { ...resumed, events: [...removed.events, ...resumed.events] };
    }
    case "event.chooseOption":
    case "missions.bonusOrder":
    case "missions.bankOrContinue":
    case "missions.drawOrStop": {
      const resumedTarget = action.type === "missions.drawOrStop" &&
        (state.optionContext?.["targetKind"] === "prisoner" ||
          (state.tier === "province" && state.optionContext?.["targetKind"] === "unit")) &&
        state.pendingEffectChoice?.stage === "outcome";
      const option = action.type === "event.chooseOption" || resumedTarget ? state.optionContext : null;
      const selected = data["optionId"];
      if (action.type === "event.chooseOption" && (!option || typeof selected !== "string" ||
          !Array.isArray(option["options"]) || !option["options"].includes(selected))) {
        return { state, events, terminal: false, outcome: null };
      }
      const continuation = option && state.pendingEffectChoice;
      const picked = continuation?.choices.find(o => o.id === selected);
      if (continuation && picked && continuation.stage !== "outcome") {
        return resumeEffects(state, String(option?.["environId"]), continuation, [...picked.effects, ...continuation.remaining]);
      }
      const selectedGroup = option?.["groupId"];
      const remainingIds = option?.["remainingGroupIds"] ?? data["remainingGroupIds"];
      if (option) {
        const env = state.environs[String(option["environId"])];
        if (!env) return { state, events, terminal: false, outcome: null };
        // Completed groups are omitted from the live board projection.
        if (typeof selectedGroup === "string" && !env.missionGroups.some(g => g.id === selectedGroup) &&
            typeof option["missionCode"] === "string" && Array.isArray(option["memberIds"])) {
          const group = { id: selectedGroup, environId: env.id, missionCode: option["missionCode"],
            role: state.activeTurnRole, accumulatedLetters: Number(option["accumulatedLetters"]),
            memberIds: option["memberIds"], isCamp: !!option["isCamp"], aborted: false };
          state = { ...state, environs: { ...state.environs,
            [env.id]: { ...env, missionGroups: [group, ...env.missionGroups] } } };
        }
        if (!resumedTarget) state = { ...state, optionContext: { ...option, selected } };
      }
      const bonus = action.type === "missions.bonusOrder";
      const banking = action.type === "missions.bankOrContinue";
      const groupId = banking ? state.pendingBankGroupIds?.[0] ?? data["groupId"] ??
        Object.values(state.environs).flatMap(env => env.missionGroups).find(group => {
          const def = state.missionDefsByKey?.[group.role + ":" + group.missionCode];
          return group.role === state.activeTurnRole && !group.aborted &&
            def?.multiLetterBehavior === "bank_or_continue" &&
            group.accumulatedLetters >= resolveEffectiveMissionMinLetters(state, group, def.minLetters) && group.accumulatedLetters < def.maxLetters;
        })?.id : undefined;
      if ((banking && !groupId) || (!banking && !option && state.pendingBankGroupIds?.length)) {
        return { state, events, terminal: false, outcome: null };
      }
      const pending = banking ? (state.pendingBankGroupIds ?? []).slice(1) : option ? [...(state.pendingBankGroupIds ?? [])] : [];
      const decision = option ? (selectedGroup ? "letters" : "event") : bonus ? "bonus" : typeof data["decision"] === "string" ? data["decision"] : "stop";
      const bonusEnv = bonus ? state.bonusOrderContext?.["environId"] : undefined;
      const targetEnvironId = typeof option?.["environId"] === "string" ? option["environId"] : typeof bonusEnv === "string" ? bonusEnv :
        typeof data["environId"] === "string" ? data["environId"] : state.missionDraw?.environId ??
        Object.values(state.environs).find(env =>
          env.missionGroups.some(g => g.role === state.activeTurnRole && !g.aborted &&
            (groupId === undefined || groupId === g.id)))?.id;
      const current = targetEnvironId ? state.environs[targetEnvironId] : undefined;
      const progress = state.missionDraw?.environId === targetEnvironId ? state.missionDraw : null;
      const drawLimit = progress?.drawLimit ?? current?.size ?? 1;
      const drawCount = progress?.drawCount ?? 0;
      if (decision === "draw" && (!current || drawCount >= drawLimit ||
          (state.missionDraw && !progress) ||
          !current.missionGroups.some(g => g.role === state.activeTurnRole && !g.aborted))) {
        return { state, events, terminal: false, outcome: null };
      }
      if (decision === "stop") {
        // Resolve earned results through the same completion path as end-of-limit
        // cleanup, without reserving any bonus cards.
        if (current?.missionGroups.some(g => {
          const def = state.missionDefsByKey?.[g.role + ":" + g.missionCode];
          return g.role === state.activeTurnRole && !g.aborted && def && g.accumulatedLetters >= resolveEffectiveMissionMinLetters(state, g, def.minLetters);
        })) {
          return step(state, { type: "missions.bonusOrder", data: { environId: current.id, groupIds: [] } }, chance);
        }
        if (current) {
          const cleanup = state.tier === "province" ? [...current.missionGroups].sort((a,b) =>
            missionRank(a) - missionRank(b)) : current.missionGroups;
          for (const original of cleanup) {
            const env = state.environs[current.id]!;
            const group = env.missionGroups.find(g => g.id === original.id);
            if (!group || group.aborted || group.role !== state.activeTurnRole) continue;
            const def = state.missionDefsByKey?.[group.role + ":" + group.missionCode];
            const minimum = resolveEffectiveMissionMinLetters(state, group, def?.minLetters ?? 3);
            state = cleanupProvinceMission(state, group, minimum);
            if (def?.onFailureEffects?.length && group.accumulatedLetters < minimum) {
              state = applyMissionEffects(state, env, group, def.onFailureEffects, chance, events, step);
              const updated = state.environs[env.id]!;
              state = { ...state, environs: { ...state.environs, [env.id]: { ...updated,
                missionGroups: updated.missionGroups.map(g => g.id === group.id ? { ...g, aborted: true } : g) } } };
              if (state.pendingEffectChoice || (state.tier === "province" && state.hasActiveDecision && state.activeDecisionKind !== "missions.drawOrStop")) return { state: { ...state, obsSeq: state.obsSeq + 1 },
                events, terminal: false, outcome: null };
            }
          }
        }
        const nextEnvirons = { ...state.environs };
        const env = targetEnvironId && nextEnvirons[targetEnvironId];
        if (env) {
          nextEnvirons[env.id] = {
            ...env, missionGroups: env.missionGroups.filter(g => g.role !== state.activeTurnRole),
          };
        }
        // Sample the shuffle lazily, one uniform choice per draw. Enumerating
        // a full permutation at cleanup would create factorially many branches.
        const nextDeck = state.deck === null ? null : {
          drawPile: [...state.deck.drawPile, ...state.deck.outsideDrawPile],
          outsideDrawPile: [],
          shuffled: true,
          discardPileCount: 0,
          resolvingCount: 0,
          reservedBonusCount: 0,
        };
        events.push({ kind: "missions.stopped", data: { role: state.activeTurnRole, environId: targetEnvironId } });
        if (state.tier === "province" && state.province && env) {
          const prior = state.province.missionSelectionContinuation;
          const completedEnvironIds = [...new Set([...(prior?.completedEnvironIds ?? []), env.id])];
          const stabilized = reconcileCustody<S>({ ...state, ...clearDecisionMetadata(state), missionDraw: null,
            missionEventHistory: [], deck: nextDeck, environs: nextEnvirons, obsSeq: state.obsSeq + 1,
            province: { ...state.province, missionSelectionContinuation: { ...prior, stage: "resolving",
              selectedEnvironId: env.id, completedEnvironIds } } }, events);
          return resumeProvinceMissions(stabilized, chance, events);
        }
        if (Object.values(nextEnvirons).some(e =>
          e.missionGroups.some(g => g.role === state.activeTurnRole && !g.aborted))) {
          // Free or reassign prisoners whose guard was lost in this environ before the next one starts.
          const stabilized = reconcileCustody({ ...state, ...clearDecisionMetadata(state), missionDraw: null,
            missionEventHistory: [], deck: nextDeck, environs: nextEnvirons, obsSeq: state.obsSeq + 1 } as S, events);
          const outcome = evaluateForwardModelInstantVictory(stabilized, "active_turn");
          if (outcome) {
            events.push({ kind: "game.ended", data: { reason: outcome.reason, winner: outcome.winner } });
            return { state: { ...stabilized, ...clearDecisionMetadata(stabilized), prisonerContext: null,
              phase: "game_over", terminalOutcome: outcome, waitingOn: [] }, events, terminal: true, outcome };
          }
          return { state: stabilized, events, terminal: false, outcome: null };
        }
        const cleanedState = {
          ...state,
          missionDraw: null, missionEventHistory: [],
          environs: nextEnvirons ?? state.environs,
          deck: nextDeck,
        } as S;
        const advanced = advancePhaseStep(cleanedState, chance, events);
        return advanced.terminal || advanced.state.hasActiveDecision ? advanced
          : { ...advanced, state: reconcileCustody(advanced.state, events) };
      }

      let nextDeck = state.deck;
      if (decision === "resume" && nextDeck?.resolvingCount && nextDeck.outsideDrawPile[0] === state.pendingMissionCard) {
        nextDeck = { ...nextDeck, resolvingCount: nextDeck.resolvingCount - 1,
          discardPileCount: nextDeck.discardPileCount + 1,
          outsideDrawPile: [...nextDeck.outsideDrawPile.slice(1), ...nextDeck.outsideDrawPile.slice(0, 1)] };
      }
      const takeCard = (batch?: string[]): string | undefined => {
        if (!nextDeck) return "draw_" + chance.resolve(makeDieRollNode("mission_draw_card", 6));
        if (!nextDeck.drawPile.length && nextDeck.discardPileCount > 0) {
          const held = nextDeck.resolvingCount + nextDeck.reservedBonusCount;
          nextDeck = { ...nextDeck, shuffled: true, discardPileCount: 0,
            drawPile: nextDeck.outsideDrawPile.slice(held),
            outsideDrawPile: nextDeck.outsideDrawPile.slice(0, held) };
        }
        const pile = nextDeck.drawPile;
        if (!pile.length) return undefined;
        const index = nextDeck.shuffled && pile.length > 1
          ? chance.resolve(makeDieRollNode("mission_shuffled_card", pile.length)) - 1 : 0;
        const id = pile[index]!;
        nextDeck = {
          ...nextDeck, drawPile: [...pile.slice(0, index), ...pile.slice(index + 1)],
          outsideDrawPile: batch ? nextDeck.outsideDrawPile : [...nextDeck.outsideDrawPile, id],
          discardPileCount: nextDeck.discardPileCount + Number(!batch),
        };
        batch?.push(id);
        return id;
      };
      const drawnCardId = decision === "draw" ? takeCard() : state.pendingMissionCard ?? undefined;
      const drawnPlanetLoyalty = decision === "draw" && current
        ? state.planets[current.planetId]?.loyalty : progress?.drawnPlanetLoyalty;
      const missionDraw = targetEnvironId ? { environId: targetEnvironId, drawLimit,
        ...(drawnPlanetLoyalty !== undefined && { drawnPlanetLoyalty }),
        drawCount: decision === "draw" ? (drawnCardId === undefined ? drawLimit : drawCount + 1) : drawCount,
      } : null;
      if (decision === "event" || decision === "letters") state = { ...state, pendingMissionCard: null };
      if (drawnCardId && current && (decision === "draw" || decision === "event")) {
        const card = state.cardEvents?.find(c => c.id === drawnCardId);
        const event = card?.[current.actionSection ?? "urban"].event;
        if (event) {
          state = resolveCardEvent(state, current, drawnCardId, event, chance, events, step, decision === "draw");
          if (decision === "draw" && state.activeDecisionKind === "item.respond" && nextDeck &&
              state.itemResponseContext?.["trigger"] === "on_action_card_drawn") {
            // Keep the card out of the discard pile until the response resumes it.
            nextDeck = { ...nextDeck, resolvingCount: nextDeck.resolvingCount + 1,
              discardPileCount: nextDeck.discardPileCount - 1,
              outsideDrawPile: [drawnCardId, ...nextDeck.outsideDrawPile.slice(0, -1)] };
          }
          if (option && !state.pendingEffectChoice) state = { ...state, optionContext: null };
          if (state.pendingMissionCard) {
            return { state: { ...state, deck: nextDeck, missionDraw,
              obsSeq: state.obsSeq + 1 }, events, terminal: false, outcome: null };
          }
        }
      }
      if (decision === "resume" && current) {
        const groups = current.missionGroups.map(g => {
          if (g.isCamp || g.role !== state.activeTurnRole) return g;
          const memberIds = g.memberIds.filter(id => current.operatives.some(o => o.id === id && o.lane === "mission_stack"));
          return { ...g, memberIds, aborted: g.aborted || !memberIds.length };
        });
        state = { ...state, pendingMissionCard: null, environs: { ...state.environs,
          [current.id]: { ...current, missionGroups: groups } } };
      }
      let nextPlanets: Record<PlanetId, RulesState["planets"][PlanetId]> | null = null;
      const bonusCount = (group: RulesEnvironState["missionGroups"][number], activate = false) => {
        const formula = state.missionDefsByKey?.[group.role + ":" + group.missionCode]?.bonusDrawFormula;
        if (!current || !formula || group.isCamp || state.missionEventHistory?.includes("block_bonus_draws")) return 0;
        let extra = 0;
        const statsDelta: Record<string, number> = {};
        const declared = new Set(group.declaredPossessionIds ?? []);
        // Freeze all selections before any single-use or breakdown effect can change eligibility.
        const selectedModes = new Map((state.tier === "province" ? state.possessions ?? [] : []).flatMap(item => {
          if (!declared.has(item.id) || !operable(state,item.id)) return [];
          const planet = state.planets[current.planetId]!;
          const mode = item.modes.find(m => m.trigger === "on_declare_mission" && (!m.when ||
            evaluateObservedCondition(m.when, { role: group.role, missionCode: group.missionCode,
              loyalty: planet.loyalty as LoyaltyLevel, environType: current.environType as EnvironType,
              isCamp: group.isCamp, members: group.memberIds.map(id => ({ stats: state.operativeStatsById?.[id] ?? {} })) }) === true));
          return [[item.id, mode] as const];
        }));
        const skipWhenRecheck = state.tier === "province";
        for (const id of skipWhenRecheck ? selectedModes.keys() : declared) {
          const area = (nextEnvirons ?? state.environs)[current.id]!;
          const owner = area.operatives.find(op => group.memberIds.includes(op.id) && op.ownedPossessionIds?.includes(id));
          if (!owner) continue;
          const item = state.possessions?.find(p => p.id === id);
          for (const mode of item?.modes ?? []) {
            if (mode.trigger !== "on_declare_mission" && mode.trigger !== "passive") continue;
            if (skipWhenRecheck && mode.trigger !== "passive" && mode !== selectedModes.get(id)) continue;
            if (mode.when?.kind === "mission_code_in" && !mode.when.codes.includes(group.missionCode)) continue;
            for (const effect of mode.effects) {
              if (effect.kind === "modify_bonus_draws") extra += effect.delta;
              if (effect.kind !== "modify_stat" || (effect.missionCodeFilter &&
                  !effect.missionCodeFilter.includes(group.missionCode))) continue;
              if (effect.stat === "mission_bonus_draws") extra += effect.delta;
              else statsDelta[effect.stat] = (statsDelta[effect.stat] ?? 0) + effect.delta;
            }
            if (!activate || mode.trigger !== "on_declare_mission") continue;
            const durability = mode.durability;
            const use = activateItem(state, id, mode.id, durability, chance, events, "mission");
            state = use.state;
            const spent = use.spent;
            if (spent) {
              if (state.tier !== "province" && durability.kind === "single_use" && !durability.returnToDeck) state = { ...state,
                unavailablePossessionIds: [...(state.unavailablePossessionIds ?? []), id] };
              const ownedPossessionIds = owner.ownedPossessionIds!.filter(pid => pid !== id);
              nextEnvirons ??= { ...state.environs };
              nextEnvirons[current.id] = { ...area, operatives: area.operatives.map(op => op !== owner ? op :
                state.tier === "province" ? stripPossession(op,id) : { ...op, ownedPossessionIds, possessionCount: ownedPossessionIds.length }) };
            }
          }
        }
        return evaluateBonusDrawFormula(formula, {
          extraBonusDraws: extra + (group.bonusDrawDelta ?? 0) +
            (state.missionEventHistory?.filter(flag => flag === "grant_extra_bonus_draw").length ?? 0),
          role: group.role, isCamp: false, groupSize: group.memberIds.length,
          loyalty: ((nextPlanets ?? state.planets)[current.planetId]?.loyalty ?? 0) as LoyaltyLevel,
          coupRating: current.coupRating ?? null,
          maxGroupStat: stat => Math.max(0, ...group.memberIds.map(id => {
            const stats = state.operativeStatsById?.[id];
            if (stat === "navigation") return state.pilotNavigationById[id] ?? 0;
            if (stat === "combat") return (stats?.combat ?? 0) - (current.operatives.find(o => o.id === id)?.wounds ?? 0);
            if (stat === "intelligence" || stat === "leadership" || stat === "endurance" || stat === "diplomacy") {
              return stats?.[stat] ?? 0;
            }
            return 0;
          }).map(value => value + (statsDelta[stat] ?? 0))),
        });
      };
      const ordered = new Map<string, number>();
      if (bonus && Array.isArray(data["groupIds"])) {
        for (const id of data["groupIds"]) if (typeof id === "string" && !ordered.has(id)) ordered.set(id, ordered.size);
      }
      let nextEnvirons: Record<EnvironId, RulesEnvironState> | null = null;
      let nextUnits: Record<UnitId, RulesUnitState> | null = null;
      let nextIntelObjective = state.intelObjective;
      let spawn: RulesState["rebellion"] = null;
      let reserves = state.reserveOperatives;
      const rewards: { environId: string; possessionId: string; eligibleOperativeIds: string[] }[] = [];
      let eliminated = state.eliminatedOperativesByRole;
      const completedGroupIds: string[] = [];
      let intelResponse = state.pendingIntelResponse;

      // 5069412719: Match mission progress strictly against the drawn card's section letters
      // and apply only the mission's configured outcome effects on completion.
      const cardSections = drawnCardId === undefined ? undefined : state.actionCardLettersById?.[drawnCardId];

      for (const [eid, env] of Object.entries(state.environs)) {
        if (targetEnvironId !== undefined && eid !== targetEnvironId) continue;
        if (!env.missionGroups.some((g) => g.role === state.activeTurnRole)) continue;

        const sectionKey = env.actionSection ?? "urban";
        const sectionLetters = cardSections?.[sectionKey];
        const hasCatalogCards = state.actionCardLettersById !== undefined;

        let envGroupsChanged = false;
        const remainingGroups: RulesEnvironState["missionGroups"][number][] = [];

        // Resolve each bonus batch before computing the next group's profile.
        const rank = (id: string) => ordered.get(id) ?? ordered.size;
        const groups = bonus ? [...env.missionGroups].sort((a, b) => rank(a.id) - rank(b.id)) : env.missionGroups;
        for (const grp of groups) {
          if (grp.role !== state.activeTurnRole || grp.aborted ||
            (banking && (decision !== "bank" || grp.id !== groupId))) {
            remainingGroups.push(grp);
            continue;
          }
          const choosing = grp.id === selectedGroup;
          const matchesCard = selectedGroup || Array.isArray(remainingIds) ? choosing || (Array.isArray(remainingIds) && remainingIds.includes(grp.id))
            : hasCatalogCards
            ? sectionLetters !== undefined && sectionLetters.includes(grp.missionCode)
            : true;
          if (!bonus && !banking && !matchesCard) {
            remainingGroups.push(grp);
            continue;
          }

          envGroupsChanged = true;
          let hits = bonus || banking || choosing ? 0 : 1;
          if (bonus && ordered.has(grp.id)) {
            const count = bonusCount(grp, true);
            const batch: string[] = [];
            for (let i = 0; i < count; i++) {
              const card = takeCard(batch);
              if (card === undefined) break;
              if (state.actionCardLettersById?.[card]?.[sectionKey]?.includes(grp.missionCode)) hits++;
            }
            if (nextDeck && batch.length) nextDeck = { ...nextDeck,
              outsideDrawPile: [...nextDeck.outsideDrawPile, ...batch],
              discardPileCount: nextDeck.discardPileCount + batch.length };
          }
          const loyalty = (nextPlanets ?? state.planets)[env.planetId]?.loyalty;
          // RUL-13 applies when letters are earned, including reserved bonus draws.
          const drawnLoyalty = bonus ? loyalty : drawnPlanetLoyalty ?? loyalty;
          const ignored = hits > 0 && grp.role === "insurgent" && grp.missionCode === "R" &&
            (loyalty !== -2 || (drawnLoyalty !== -2 && !allowsSameCardRebellion(state.ruleset ?? DEFAULT_STAR_SYSTEM_RULESET_CONFIG)));
          if (ignored) events.push({ kind: "mission.letter_ignored_loyalty",
            data: { groupId: grp.id, missionCode: grp.missionCode, loyalty: drawnLoyalty } });
          const nextLetters = grp.accumulatedLetters + (ignored ? 0 : hits);
          const mDef = state.missionDefsByKey?.[`${grp.role}:${grp.missionCode}`];
          const minLetters = resolveEffectiveMissionMinLetters(state, grp, mDef?.minLetters ?? 3);
          const maxLetters = mDef?.maxLetters ?? minLetters;
          const needsChoice = !choosing && !bonus && !banking && mDef?.multiLetterBehavior === "bank_or_continue" &&
            nextLetters >= minLetters && nextLetters < maxLetters;
          if (needsChoice) pending.push(grp.id);
          const completed = !needsChoice && nextLetters >= minLetters;

          if (!completed) {
            remainingGroups.push({ ...grp, accumulatedLetters: nextLetters });
            continue;
          }

          if (grp.role === "hegemony" && grp.missionCode === "I" && !choosing &&
              data["respondedGroupId"] !== grp.id && env.operatives.some(op => op.role === "insurgent" &&
                !op.disabledThisPhase && (op.lane === "mission_stack" || op.lane === "military_stack"))) {
            intelResponse = { environId: eid, groupId: grp.id, bonus };
            remainingGroups.push({ ...grp, accumulatedLetters: nextLetters });
            continue;
          }
          completedGroupIds.push(grp.id);
          const outcomeKey = String(Math.min(nextLetters, maxLetters));
          const configuredEffects =
            mDef?.outcomesByLetterCount[outcomeKey] ??
            mDef?.outcomesByLetterCount[String(minLetters)] ??
            [];

          const queue = choosing && continuation && (picked || resumedTarget)
            ? [...(picked?.effects ?? []), ...continuation.remaining] : [...configuredEffects];
          while (queue.length) {
            const effect = queue.shift()!;
            const planet = (nextPlanets ?? state.planets)[env.planetId];
            const enemies = Object.values(nextUnits ?? state.units).filter(u => u.role !== grp.role &&
              u.environId === eid);
            if (state.tier === "province" && (effect.kind === "subvert_enemy_units" || effect.kind === "eliminate_enemy_units")) {
              const rest = groups.slice(groups.indexOf(grp) + 1);
              const active = { ...grp, accumulatedLetters: nextLetters };
              const area = { ...(nextEnvirons ?? state.environs)[eid]!, missionGroups: [...remainingGroups, active, ...rest] };
              const result: S = applyMissionEffects<S>({ ...state, ...clearDecisionMetadata(state), deck: nextDeck, missionDraw,
                pendingEffectChoice: null, optionContext: null, intelObjective: nextIntelObjective,
                planets: nextPlanets ?? state.planets, units: nextUnits ?? state.units,
                environs: { ...(nextEnvirons ?? state.environs), [eid]: area } }, area, active, [effect], chance, events, step);
              if (result.pendingEffectChoice) {
                return { state: { ...result, obsSeq: state.obsSeq + 1, pendingBankGroupIds: pending,
                  pendingEffectChoice: { ...result.pendingEffectChoice, stage: "outcome", remaining: queue },
                  optionContext: { ...result.optionContext, groupId: grp.id, remainingGroupIds: rest.filter(g =>
                    !banking && !bonus && (Array.isArray(remainingIds) ? remainingIds.includes(g.id) :
                      !hasCatalogCards || sectionLetters?.includes(g.missionCode))).map(g => g.id) } },
                  events, terminal: false, outcome: null };
              }
              state = result;
              nextUnits = { ...result.units };
              nextEnvirons = { ...result.environs };
              nextPlanets = { ...result.planets };
              continue;
            }
            if (effect.kind === "establish_camp") {
              nextEnvirons ??= { ...state.environs };
              const usableTurn = state.turn + 1;
              nextEnvirons[eid] = { ...nextEnvirons[eid]!, hasInsurgentCamp: true, campUsableTurn: usableTurn };
              events.push({ kind: "environ.camp_established", data: { environId: eid, usableTurn } });
            } else if (effect.kind === "choose_one" || effect.kind === "subvert_enemy_units") {
              const removals = effect.kind === "subvert_enemy_units"
                ? subversionChoices(effect, enemies, state.unitTemplates) : null;
              const feasible = effect.kind === "subvert_enemy_units"
                ? [...removals!.keys()].map(id => ({ id, effects: [effect] }))
                : effect.options.filter(o => {
                  const condition = o.feasibleWhen;
                  if (!condition) return true;
                  if (condition.kind === "base_state") {
                    return planet?.actualController === (condition.owner === "actor" ? grp.role :
                      grp.role === "insurgent" ? "hegemony" : "insurgent") &&
                      planet.pdbStatus === condition.status && planet.pdbLevel >= (condition.minLevel ?? 0);
                  }
                  if (condition.kind === "enemy_present_in_environ") {
                    return enemies.some(u => o.effects.every(e => e.kind !== "eliminate_enemy_units" ||
                      !e.staticMilitiaOnly || (!u.mobile && u.environCombat === 1)));
                  }
                  return false;
                });
              if (effect.chooser !== "random" && feasible.length > 1 &&
                  !(choosing && (!continuation || effect.kind === "subvert_enemy_units") && feasible.some(o => o.id === selected))) {
                const rest = groups.slice(groups.indexOf(grp) + 1);
                const area = (nextEnvirons ?? state.environs)[eid]!;
                const owner = effect.chooser === "non_phasing"
                  ? (grp.role === "insurgent" ? "hegemony" : "insurgent") : grp.role;
                return { state: { ...state, deck: nextDeck, missionDraw, obsSeq: state.obsSeq + 1,
                  planets: nextPlanets ?? state.planets, units: nextUnits ?? state.units,
                  environs: { ...(nextEnvirons ?? state.environs), [eid]: { ...area,
                    missionGroups: [...remainingGroups, { ...grp, accumulatedLetters: nextLetters }, ...rest] } },
                  hasActiveDecision: true, activeDecisionKind: "event.chooseOption", activeDecisionOwnerRole: owner,
                  activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
                  pendingBankGroupIds: pending, pendingIntelResponse: intelResponse,
                  pendingEffectChoice: { stage: "outcome", groupId: grp.id, choices: feasible, remaining: queue },
                  optionContext: { environId: eid, groupId: grp.id, options: feasible.map(o => o.id),
                    remainingGroupIds: rest.filter(g => !banking && !bonus && (Array.isArray(remainingIds)
                      ? remainingIds.includes(g.id) : !hasCatalogCards || sectionLetters?.includes(g.missionCode))).map(g => g.id) },
                }, events, terminal: false, outcome: null };
              }
              const option = effect.chooser === "random" && feasible.length > 1
                ? feasible[chance.resolve(makeDieRollNode("mission_choice_" + grp.id, feasible.length)) - 1]
                : (choosing ? feasible.find(o => o.id === selected) : undefined) ?? feasible[0];
              if (!option) continue;
              if (effect.kind === "choose_one") {
                queue.unshift(...option.effects);
                continue;
              }
              const victims = removals!.get(option.id)!;
              nextUnits ??= { ...state.units };
              nextEnvirons ??= { ...state.environs };
              const area = nextEnvirons[eid]!;
              for (const victim of victims) delete nextUnits[victim.id];
              const unitIds = area.unitIds.filter(id => !victims.some(u => u.id === id));
              const tpl = state.unitTemplates?.find(t => t.role === grp.role && t.category === effect.spawnUnitCategory &&
                (!t.environAffinity || t.environAffinity === area.environType));
              let spawnedUnitId: UnitId | null = null;
              let spawnedStatus = "on_map";
              if (tpl) {
                spawnedUnitId = "subvert_" + state.obsSeq + "_" + events.length;
                const unit: RulesUnitState = { id: spawnedUnitId, role: grp.role, templateId: tpl.id,
                  environId: eid, environCombat: tpl.environCombat, mobile: tpl.mobile, revealed: true,
                  ...(tpl.environAffinity && { environAffinity: tpl.environAffinity }) };
                if (unitIds.filter(id => nextUnits![id]?.role === grp.role).length >= (area.size ?? Infinity)) {
                  spawnedStatus = "withheld";
                  state = { ...state, withheldRebels: [...(state.withheldRebels ?? []), unit] };
                } else {
                  nextUnits[unit.id] = unit;
                  unitIds.push(unit.id);
                }
              }
              nextEnvirons[eid] = { ...area, unitIds };
              events.push({ kind: "units.subverted", data: { environId: eid, spawnedUnitId, spawnedStatus,
                removedUnits: victims.map(u => ({ unitId: u.id, templateId: u.templateId })) } });
            } else if (effect.kind === "acquire_possession") {
              const defs = state.possessions ?? [];
              const profile = state.possessionClassification ?? "faq";
              const used = new Set([...(state.unavailablePossessionIds ?? []), ...rewards.map(r => r.possessionId),
                ...Object.values(nextEnvirons ?? state.environs).flatMap(e =>
                  e.operatives.flatMap(o => o.ownedPossessionIds ?? []))]);
              if (state.tier === "province" && state.province) {
                for (const area of [...Object.values(state.province.orbits), ...state.province.driftStacks])
                  for (const op of area.operatives) for (const id of op.ownedPossessionIds ?? []) used.add(id);
                for (const op of state.transit?.passengers ?? []) for (const id of op.ownedPossessionIds ?? []) used.add(id);
              }
              const pool = defs.filter(p => !used.has(p.id));
              if (state.tier !== "province") pool.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
              for (let i = 0; i < effect.count && pool.length; i++) {
                const index = pool.length === 1 ? 0 : chance.resolve(makeDieRollNode("possession_" + grp.id + "_" + i, pool.length)) - 1;
                const picked = pool.splice(index, 1)[0]!;
                const cls = picked.classificationByProfile[profile];
                const area = (nextEnvirons ?? state.environs)[eid]!;
                const eligible = grp.memberIds.filter(id => {
                  const op = area.operatives.find(o => o.id === id);
                  if (!op || (op.lane !== "mission_stack" && op.lane !== "military_stack")) return false;
                  return cls.maxPerOperative === null || (op.ownedPossessionIds ?? []).filter(pid =>
                    defs.find(d => d.id === pid)?.classificationByProfile[profile].kind === cls.kind
                  ).length < cls.maxPerOperative;
                });
                if (!eligible.length) continue;
                if (eligible.length > 1 && effect.count === 1) {
                  rewards.push({ environId: eid, possessionId: picked.id, eligibleOperativeIds: state.tier === "province" ? eligible : eligible.sort() });
                  continue;
                }
                nextEnvirons ??= { ...state.environs };
                nextEnvirons[eid] = grantPossession(area, eligible[0]!, picked.id);
                events.push({ kind: "possession.acquired", data: { operativeId: eligible[0], possessionId: picked.id } });
              }
            } else if (effect.kind === "free_prisoners") {
              const area = (nextEnvirons ?? state.environs)[eid]!;
              const operativeIds = area.operatives.filter(op => op.role === grp.role && op.lane === "prisoner")
                .map(op => op.id);
              if (state.tier !== "province") operativeIds.sort();
              if (effect.maxCount <= 0) continue;
              if (operativeIds.length > effect.maxCount) {
                const rest = groups.slice(groups.indexOf(grp) + 1);
                return { state: { ...state, deck: nextDeck, missionDraw, obsSeq: state.obsSeq + 1,
                  planets: nextPlanets ?? state.planets, units: nextUnits ?? state.units,
                  environs: { ...(nextEnvirons ?? state.environs), [eid]: { ...area,
                    missionGroups: [...remainingGroups, { ...grp, accumulatedLetters: nextLetters }, ...rest] } },
                  hasActiveDecision: true, activeDecisionKind: "missions.chooseTarget", activeDecisionOwnerRole: grp.role,
                  activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
                  pendingBankGroupIds: pending, pendingIntelResponse: intelResponse,
                  pendingEffectChoice: { stage: "outcome", groupId: grp.id, choices: [], remaining: queue },
                  optionContext: { environId: eid, groupId: grp.id, targetKind: "prisoner",
                    requiredCount: effect.maxCount, eligibleTargetIds: operativeIds,
                    remainingGroupIds: rest.filter(g => !banking && !bonus && (Array.isArray(remainingIds)
                      ? remainingIds.includes(g.id) : !hasCatalogCards || sectionLetters?.includes(g.missionCode))).map(g => g.id) },
                }, events, terminal: false, outcome: null };
              }
              if (!operativeIds.length) continue;
              const detected = area.operatives.some(op => op.role === grp.role && op.lane === "mission_stack" && op.detected);
              nextEnvirons ??= { ...state.environs };
              nextEnvirons[eid] = { ...area, operatives: area.operatives.map(op => operativeIds.includes(op.id)
                ? { ...op, lane: "mission_stack", guardedById: null, detected } : op) };
              events.push({ kind: "prisoners.freed", data: { environId: eid, operativeIds } });
            } else if (effect.kind === "recruit_operative") {
              const pool = (reserves ?? []).filter(op => op.role === grp.role);
              for (let i = 0; i < effect.count && pool.length; i++) {
                const index = pool.length === 1 ? 0 : chance.resolve(makeDieRollNode("recruit_" + grp.id + "_" + i, pool.length)) - 1;
                const picked = pool.splice(index, 1)[0]!;
                reserves = reserves!.filter(op => op.id !== picked.id);
                nextEnvirons ??= { ...state.environs };
                const origin = nextEnvirons[eid]!;
                const signature = picked.signatureTransportId;
                const transportId = signature && state.transports?.some(t => t.id === signature) &&
                  !Object.values(nextEnvirons).some(e => e.operatives.some(op => op.transportId === signature))
                  ? signature : null;
                const detected = origin.operatives.some(op => op.role === grp.role && op.lane === "mission_stack" && op.detected);
                nextEnvirons[eid] = { ...origin, operatives: [...origin.operatives, {
                  id: picked.id, role: grp.role, environId: eid, lane: "mission_stack", wounds: 0, detected,
                  actedThisTurn: false, disabledThisPhase: false, ownedPossessionIds: [], possessionCount: 0,
                  transportId, guardedById: null,
                }] };
                events.push({ kind: "operative.recruited", data: { operativeId: picked.id, environId: eid, signatureTransportId: transportId } });
              }
            } else if (effect.kind === "kill_operatives") {
              const origin = (nextEnvirons ?? state.environs)[eid]!;
              const targets = effect.scope === "designated_target" ? [grp.targetOperativeId] : grp.memberIds;
              const victims = origin.operatives.filter(op => targets.includes(op.id))
                .slice(0, effect.count === "all" ? undefined : effect.count);
              if (!victims.length) continue;
              const counts = { ...(eliminated ?? { insurgent: 0, hegemony: 0 }) };
              for (const victim of victims) counts[victim.role]++;
              eliminated = counts;
              nextEnvirons ??= { ...state.environs };
              const result = removeMissionFatalities({ ...state, units: nextUnits ?? state.units },
                origin, new Set(victims.map(op => op.id)));
              state = result.state;
              nextEnvirons[eid] = { ...origin, operatives: result.operatives };
            } else if (effect.kind === "eliminate_enemy_units") {
              const candidates = effect.targetScope === "environ" ? enemies :
                Object.values(nextUnits ?? state.units).filter(u => u.role !== grp.role &&
                  state.environs[u.environId]?.planetId === env.planetId);
              for (const unit of candidates.filter(u => !effect.staticMilitiaOnly ||
                (!u.mobile && u.environCombat === 1)).slice(0, effect.maxUnits)) {
                nextUnits ??= { ...state.units };
                delete nextUnits[unit.id];
                nextEnvirons ??= { ...state.environs };
                const origin = nextEnvirons[unit.environId]!;
                nextEnvirons[unit.environId] = { ...origin, unitIds: origin.unitIds.filter(id => id !== unit.id) };
              }
            } else if (effect.kind === "shift_loyalty" || effect.kind === "set_loyalty") {
              const curPlanets = nextPlanets ?? state.planets;
              const planet = curPlanets[env.planetId];
              if (planet !== undefined && planet.loyalty !== null) {
                if (isLoyaltyLocked(normalizePlanetControlState(planet.controlState))) continue;
                const nextLoyalty = effect.kind === "set_loyalty" ? effect.level :
                  shiftLoyaltyValue(planet.loyalty as LoyaltyLevel, effect.delta, effect.direction, grp.role);
                const coupMarker = planet.coupMarker || (effect.kind === "shift_loyalty" && effect.placeCoupMarker === true);
                if (nextLoyalty <= -1) {
                  nextEnvirons ??= { ...state.environs };
                  removePlanetCamps(nextEnvirons, planet.environIds);
                }
                if (nextLoyalty !== planet.loyalty || coupMarker !== planet.coupMarker) {
                  if (nextPlanets === null) nextPlanets = { ...state.planets };
                  nextPlanets[env.planetId] = { ...planet, loyalty: nextLoyalty, coupMarker };
                }
              }
            } else if (effect.kind === "start_rebellion") {
              const curPlanets = nextPlanets ?? state.planets;
              const planet = curPlanets[env.planetId];
              if (planet && (planet.controlState === "hegemony_controlled" || planet.controlState === "rebellion_stopped")) {
                const defs = state.encounterSystems?.flatMap(sys => sys.planets).find(p => p.id === planet.id)?.environs;
                nextEnvirons ??= { ...state.environs };
                const placements = [];
                for (const id of state.tier === "province" ? planet.environIds : [...planet.environIds].sort()) {
                  const area = nextEnvirons[id];
                  if (!area) continue;
                  nextEnvirons[id] = { ...area, hasInsurgentCamp: false };
                  const rating = defs?.find(e => e.id === id)?.resourceRating ?? 0;
                  const multiplier = planet.controlState === "rebellion_stopped" ? Number(planet.popularSurgeEnvironId !== null)
                    : planet.popularSurgeEnvironId === id ? 2 : 1;
                  if (rating * multiplier > 0) placements.push({ environId: id, availableFp: rating * multiplier });
                }
                if (placements.length) spawn = { planetId: planet.id, placements, battles: [] };
                events.push({ kind: "rebellion.started", data: { planetId: planet.id, placements } });
                if (nextPlanets === null) nextPlanets = { ...state.planets };
                nextPlanets[env.planetId] = { ...planet, controlState: "rebellion" };
              }
            } else if (effect.kind === "stop_rebellion") {
              const curPlanets = nextPlanets ?? state.planets;
              const planet = curPlanets[env.planetId];
              if (planet && ["rebellion", "insurgent_controlled"].includes(normalizePlanetControlState(planet.controlState))) {
                if (nextPlanets === null) nextPlanets = { ...state.planets };
                nextPlanets[env.planetId] = { ...planet, controlState: "rebellion_stopped", loyalty: -2 };
              }
            } else if (effect.kind === "reveal_enemy_military") {
              const areas = effect.scope === "planet" ? planet?.environIds ?? [] : [eid];
              let unitCount = 0;
              for (const id of areas) {
                for (const uid of (nextEnvirons ?? state.environs)[id]?.unitIds ?? []) {
                  const unit = (nextUnits ?? state.units)[uid];
                  if (!unit || unit.role === grp.role) continue;
                  nextUnits ??= { ...state.units };
                  nextUnits[uid] = { ...unit, revealedThroughTurn: state.turn };
                  unitCount++;
                }
              }
              events.push({ kind: "military.revealed", data: { scope: effect.scope, planetId: env.planetId, unitCount } });
            } else if (effect.kind === "detect_operatives") {
              const areas = effect.scope === "enemy_on_planet" ? planet?.environIds ?? [] : [eid];
              const role = effect.scope === "mission_group" || effect.scope === "phasing_in_environ"
                ? grp.role : grp.role === "insurgent" ? "hegemony" : "insurgent";
              for (const id of areas) {
                const area = (nextEnvirons ?? state.environs)[id];
                if (!area) continue;
                const ops = area.operatives.map(op => op.role === role && op.lane === "mission_stack" &&
                  (effect.scope !== "mission_group" || grp.memberIds.includes(op.id)) ? { ...op, detected: true } : op);
                nextEnvirons ??= { ...state.environs };
                nextEnvirons[id] = { ...area, operatives: applyMissionStackContagion(ops, role) };
              }
            } else if (effect.kind === "set_intel_objective") {
              if (!nextIntelObjective[grp.role]) {
                nextIntelObjective = { ...nextIntelObjective, [grp.role]: true };
              }
            } else if (effect.kind === "set_pdb_status") {
              const curPlanets = nextPlanets ?? state.planets;
              const planet = curPlanets[env.planetId];
              if (planet !== undefined && planet.pdbStatus !== effect.status) {
                if (nextPlanets === null) nextPlanets = { ...state.planets };
                nextPlanets[env.planetId] = { ...planet, pdbStatus: effect.status };
              }
            } else if (effect.kind === "modify_pdb_level") {
              const curPlanets = nextPlanets ?? state.planets;
              const planet = curPlanets[env.planetId];
              if (planet !== undefined) {
                const nextLvl = Math.max(0, Math.min(2, planet.pdbLevel + effect.delta));
                if (nextLvl !== planet.pdbLevel) {
                  if (nextPlanets === null) nextPlanets = { ...state.planets };
                  nextPlanets[env.planetId] = { ...planet, pdbLevel: nextLvl };
                }
              }
            }
          }
        }

        if (envGroupsChanged) {
          if (nextEnvirons === null) nextEnvirons = { ...state.environs };
          nextEnvirons[eid] = { ...nextEnvirons[eid]!, missionGroups: remainingGroups };
        }
        break;
      }

      const nextState = {
        ...state,
        ...clearDecisionMetadata(state),
        obsSeq: state.obsSeq + 1,
        deck: nextDeck,
        environs: nextEnvirons ?? state.environs,
        planets: !spawn && (nextPlanets || nextUnits) && current
          ? recomputePlanetsControl(state, nextPlanets ?? state.planets, nextEnvirons ?? state.environs,
            nextUnits ?? state.units, [current.planetId])
          : nextPlanets ?? state.planets,
        units: nextUnits ?? state.units,
        intelObjective: nextIntelObjective,
        ...(reserves && { reserveOperatives: reserves }),
        ...(eliminated && { eliminatedOperativesByRole: eliminated }),
        missionDraw,
        ...(option && { optionContext: null, pendingEffectChoice: null }),
        ...(bonus && { bonusOrderContext: null }),
        pendingBankGroupIds: pending,
        ...(pending.length ? {
          hasActiveDecision: true, activeDecisionOwnerRole: state.activeTurnRole,
          activeDecisionKind: "missions.bankOrContinue", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        } : {}),
      } as S;
      if (banking) {
        events.push({ kind: "missions.bankOrContinue", data: { decision, groupId, completedGroupIds } });
      } else events.push({
        kind: bonus ? "missions.bonusResolved" : "missions.drawn",
        data: {
          cardId: drawnCardId,
          remainingDrawPile: nextDeck?.drawPile.length ?? 0,
          completedGroupIds,
        },
      });
      if (intelResponse && !rewards.length) {
        return { state: { ...nextState, hasActiveDecision: true, activeDecisionOwnerRole: "insurgent",
          activeDecisionKind: "item.respond", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          pendingIntelResponse: null, itemResponseContext: { ...intelResponse, trigger: "on_opponent_mission_success",
            triggerKey: "mission:hegemony_I", missionCode: "I" } }, events, terminal: false, outcome: null };
      }
      const remaining = missionDraw ? nextState.environs[missionDraw.environId]?.missionGroups
        .filter(g => g.role === state.activeTurnRole && !g.aborted) ?? [] : [];
      const finishedBonus = bonus || (banking && data["bonusResolved"] === true);
      const shouldCleanUp = missionDraw && (finishedBonus || !remaining.length || missionDraw.drawCount >= drawLimit);
      const bonusPending = !!shouldCleanUp && !finishedBonus && remaining.some(g => bonusCount(g) > 0);
      if (rewards.length) {
        return { state: { ...nextState, hasActiveDecision: true, activeDecisionOwnerRole: state.activeTurnRole,
          activeDecisionKind: "reward.assign", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          pendingIntelResponse: intelResponse, rewardContext: { ...rewards[0], remaining: rewards.slice(1), bonusPending,
            cleanup: !!shouldCleanUp, spawn } }, events, terminal: false, outcome: null };
      }
      if (spawn) {
        return continueRebellion<S>({ ...nextState, rebellion: { ...spawn,
          ...(shouldCleanUp && missionDraw && { cleanupEnvironId: missionDraw.environId, bonusPending }) } }, chance, events);
      }
      if (!pending.length && missionDraw && shouldCleanUp) {
        if (bonusPending) {
          return { state: { ...nextState, hasActiveDecision: true, activeDecisionOwnerRole: state.activeTurnRole,
            activeDecisionKind: "missions.bonusOrder", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          } as S, events, terminal: false, outcome: null };
        }
        // Continuing at the limit still earns the deferred result at the accumulated letter count.
        if (!bonus && remaining.some(g => {
          const def = state.missionDefsByKey?.[g.role + ":" + g.missionCode];
          return def && g.accumulatedLetters >= resolveEffectiveMissionMinLetters(state, g, def.minLetters);
        })) {
          const deferred = step(nextState, { type: "missions.bonusOrder", data: { groupIds: [] } }, chance);
          return { ...deferred, events: [...events, ...deferred.events] };
        }
        const cleanup = step(nextState, { type: "missions.drawOrStop",
          data: { decision: "stop", environId: missionDraw.environId } }, chance);
        return { ...cleanup, events: [...events, ...cleanup.events] };
      }
      return { state: nextState, events, terminal: false, outcome: null };
    }

    case "loss.allocate":
    case "stack.overflow": {
      let requestedIds = Array.isArray(data["unitIds"])
        ? (data["unitIds"] as readonly UnitId[])
        : [];
      if (action.type === "stack.overflow" && state.lossContext) {
        const eligible = state.lossContext["eligibleUnitIds"];
        if (!Array.isArray(eligible) || requestedIds.length !== state.lossContext["maxFeasibleRemoval"] ||
            new Set(requestedIds).size !== requestedIds.length || requestedIds.some(id => !eligible.includes(id))) {
          return { state, events, terminal: false, outcome: null };
        }
      }
      if (action.type === "loss.allocate" && state.pendingCombatLosses) {
        const { selected, remaining } = state.pendingCombatLosses;
        const eligible = state.lossContext?.["eligibleUnitIds"];
        const strength = requestedIds.reduce((sum, id) => sum + (state.units[id]?.environCombat ?? 0), 0);
        if (!Array.isArray(eligible) || requestedIds.some(id => !eligible.includes(id)) ||
            new Set(requestedIds).size !== requestedIds.length || strength !== state.lossContext?.["maxFeasibleRemoval"]) {
          return { state, events, terminal: false, outcome: null };
        }
        requestedIds = [...selected, ...requestedIds];
        const [next, ...rest] = remaining;
        if (next) return { state: { ...state, obsSeq: state.obsSeq + 1,
          activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1, activeDecisionOwnerRole: next.role,
          lossContext: next.context, pendingCombatLosses: { selected: requestedIds, remaining: rest } },
          events, terminal: false, outcome: null };
        state = { ...state, pendingCombatLosses: null };
      }
      const removedIds: UnitId[] = [];
      const affectedPlanetIds: PlanetId[] = [];
      let nextUnits: Record<UnitId, RulesUnitState> | null = null;
      let nextEnvirons: Record<EnvironId, RulesEnvironState> | null = null;

      for (const uid of requestedIds) {
        const curUnits = nextUnits ?? state.units;
        const unit = curUnits[uid];
        if (unit === undefined) continue;
        if (nextUnits === null) nextUnits = { ...state.units };
        delete nextUnits[uid];
        removedIds.push(uid);

        const curEnvs = nextEnvirons ?? state.environs;
        const env = curEnvs[unit.environId];
        if (env !== undefined) {
          if (nextEnvirons === null) nextEnvirons = { ...state.environs };
          nextEnvirons[env.id] = {
            ...env,
            unitIds: env.unitIds.filter((id) => id !== uid),
          };
          affectedPlanetIds.push(env.planetId);
        }
      }

      const finalUnits = nextUnits ?? state.units;
      const finalEnvirons = nextEnvirons ?? state.environs;
      const finalPlanets =
        affectedPlanetIds.length > 0
          ? recomputePlanetsControl(state, state.planets, finalEnvirons, finalUnits, affectedPlanetIds)
          : state.planets;

      const nextState = {
        ...state,
        ...clearDecisionMetadata(state),
        obsSeq: state.obsSeq + 1,
        units: finalUnits,
        environs: finalEnvirons,
        planets: finalPlanets,
      } as S;
      events.push({
        kind: "losses.allocated",
        data: { kind: action.type, removedUnitIds: removedIds },
      });
      if (action.type === "stack.overflow" && state.lossContext?.["context"] === "stack_overflow" &&
          ["movement", "surface_movement_and_landings", "interplanetary_movement"].includes(state.phase)) {
        return advancePhaseStep<S>({ ...nextState, lossContext: null }, chance, events);
      }
      if (action.type === "loss.allocate" && (state.lossContext?.["context"] === "military_combat" ||
          state.phase === "military_combat" || state.phase === "environ_military_combat")) {
        const id = state.lossContext?.["environId"] ?? data["environId"] ?? state.units[removedIds[0]!]?.environId;
        const area = typeof id === "string" ? finalEnvirons[id] : undefined;
        if (area) {
          const next: S = { ...nextState, lossContext: null,
            resolvedCombatEnvironIds: state.rebellion?.inCombat ? state.resolvedCombatEnvironIds ?? []
              : [...new Set([...(state.resolvedCombatEnvironIds ?? []), area.id])] };
          return resumeBattle(next, area, state.activeDecisionOrdinal, chance, events);
        }
      }
      return { state: nextState, events, terminal: false, outcome: null };
    }

    case "concede": {
      const concedingRole = (data["role"] as Role | undefined) ?? state.activeTurnRole;
      const winner: Role = concedingRole === "insurgent" ? "hegemony" : "insurgent";
      const score = state.tier === "province" ? provinceVictory(state, "deadline") : null;
      const outcome: ObservedTerminalOutcome = {
        winner, reason: "concession", finalVp: score?.finalVp ?? { insurgent: 0, hegemony: 0 },
        ...(state.tier === "province" && state.province && { endedAtPhase: state.province.clock.phase,
          endedAtTurnSlot: state.province.clock.turnSlot, endedAtTurn: state.turn, endedAtActiveTurnRole: state.activeTurnRole }),
      };
      const nextState = {
        ...state,
        obsSeq: state.obsSeq + 1,
        phase: "game_over",
        waitingOn: [],
        hasActiveDecision: false,
        terminalOutcome: outcome,
      } as S;
      events.push({ kind: "game.conceded", data: { concedingRole, winner } });
      return { state: nextState, events, terminal: true, outcome };
    }

    case "advance_phase":
    case "pass":
    default: {
      return advancePhaseStep(state, chance, events);
    }
  }
}
