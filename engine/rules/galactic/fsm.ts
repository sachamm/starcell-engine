/**
 * 5-Stage Galactic Setup & 9-Stage 4-Player-Turn Galactic FSM
 * (`docs/RULES_SPEC_T3.md` §1).
 *
 * Key normative invariants:
 * - `playerTurnOrdinal` increments monotonically across the entire match (`1, 2, 3, 4, 5, ...`).
 * - `turnSlot` cycles `1..4` within each Game Turn:
 *   `1`: Insurgent PT1, `2`: Hegemony PT2, `3`: Insurgent PT3, `4`: Hegemony PT4.
 * - Stage 1 Galactic Event draw is non-recycling, public, and emits a non-blocking
 *   `PresentationBeat` (NEVER a blocking `DecisionKind`).
 *   Event durations: `immediate`, `until_game_turn_end`, `permanent`.
 * - PT2 Mid-Turn Checkpoint & PT4 End-of-Turn Checkpoint execute in strict sub-step order:
 *   (1) `relocation_recheck` -> (2) `control_and_cleanup` -> (3) `victory_evaluation` -> (4) `cooldown_decrement`.
 */

import type { EntityId, EnvironId, PlanetId, UnitId, UnitTemplateId } from "../../core/ids.js";
import type { PresentationBeat } from "../../core/presentation.js";
import { rollDieRouted } from "../../core/rng-adapter.js";
import {
  buildOrbitalDetectionProfile,
  resolveOrbitalDetectionRoll,
} from "../province/orbital-detection.js";
import { appendPresentationBeat, makePatch } from "./beats.js";
import { hasTaxableScheduledProvince } from "./economy.js";
import {
  applyActiveGalacticEventsForPhase,
  buildEventChoiceScope,
  clearPhaseDisabledOperatives,
  enforceGalacticCampRemovalForPlanets,
  executeGalacticEventEffects,
  expireGalacticOperativeStatModifiers,
  type GalacticEventSelectionMaps,
  normalizeGalacticTargetPhase,
  placeGalacticWithheldUnits,
  recomputeGalacticPlanetsControl,
} from "./events.js";
import { classifyMilitaryPresence, lookupPlanetControlCell } from "../tables/planet-control.js";
import { isPlanetHqEligible } from "./hq-fixed.js";
import type {
  ActiveGalacticEventRecord,
  GalacticCheckpointSubStep,
  GalacticEnvironState,
  GalacticOperativeState,
  GalacticPlanetState,
  GalacticStage,
  GalacticState,
  GalacticStepResult,
  GalacticUnitState,
  GalacticValidationResult,
  SetupDeployAction,
} from "./types.js";
import { evaluateGalacticVictory } from "./victory.js";

export interface RelocationRecheckHook {
  (state: GalacticState): GalacticStepResult;
}

/** Ratings of the transport carrying a relocating HQ; Tier 3 state does not record them. */
export interface GalacticRelocationTransport {
  readonly maneuver: number;
  readonly pilotNavigation: number;
  readonly ignorePilotNavCap?: boolean;
  readonly alreadyDetected?: boolean;
}

export interface GalacticEventChoiceOptions extends GalacticEventSelectionMaps {
  readonly byStage?: Readonly<Partial<Record<GalacticStage, GalacticEventSelectionMaps>>>;
}

function resolveStageEventOptions(
  stage: GalacticStage,
  options?: GalacticEventChoiceOptions,
): GalacticEventSelectionMaps | undefined {
  if (options === undefined) {
    return undefined;
  }
  const stageOverride = options.byStage?.[stage];
  if (stageOverride === undefined) {
    return options;
  }
  return {
    chosenOptionIdByEventId: {
      ...(options.chosenOptionIdByEventId ?? {}),
      ...(stageOverride.chosenOptionIdByEventId ?? {}),
    },
    chosenUnitIdsByEventId: {
      ...(options.chosenUnitIdsByEventId ?? {}),
      ...(stageOverride.chosenUnitIdsByEventId ?? {}),
    },
    chosenOperativeIdsByEventId: {
      ...(options.chosenOperativeIdsByEventId ?? {}),
      ...(stageOverride.chosenOperativeIdsByEventId ?? {}),
    },
    chosenPossessionIdsByEventId: {
      ...(options.chosenPossessionIdsByEventId ?? {}),
      ...(stageOverride.chosenPossessionIdsByEventId ?? {}),
    },
    chosenStatByEventId: {
      ...(options.chosenStatByEventId ?? {}),
      ...(stageOverride.chosenStatByEventId ?? {}),
    },
    ...(options.promptEveryChoiceByEventId !== undefined ||
    stageOverride.promptEveryChoiceByEventId !== undefined
      ? {
          promptEveryChoiceByEventId: {
            ...(options.promptEveryChoiceByEventId ?? {}),
            ...(stageOverride.promptEveryChoiceByEventId ?? {}),
          },
        }
      : {}),
  };
}

/** Stops the FSM while a seat still owes a Planetary Secret decision. Names no detail. */
function assertNoPendingSecretResolution(state: GalacticState): void {
  if ((state.pendingSecretResolution ?? null) !== null) {
    throw new Error("A pending Planetary Secret decision must be resolved first.");
  }
}

/**
 * Rolls HQ transport arrival detection with the shared orbital detection rules
 * (`docs/RULES_SPEC_T2.md` §2.2). Tier 3 has no separate orbit lane, so every Hegemony unit at
 * the planet contributes its `spaceCombat`. Consumes no die when detection is impossible.
 */
function rollRelocationArrivalDetection(
  state: GalacticState,
  planet: GalacticPlanetState,
  transport: GalacticRelocationTransport | undefined,
): { readonly state: GalacticState; readonly detected: boolean } {
  const pdbIsHostile = planet.actualController === "hegemony";
  const profile = buildOrbitalDetectionProfile({
    ...(transport ?? { maneuver: 0, pilotNavigation: 1 }),
    alreadyDetected: transport?.alreadyDetected ?? false,
    pdbLevel: pdbIsHostile ? planet.pdbLevel : null,
    pdbStatus: pdbIsHostile ? planet.pdbStatus : "absent",
    scannerPdbShift: pdbIsHostile ? (planet.effectivePdbLevelDelta ?? 0) : 0,
    orbitalUnits: Object.values(state.units)
      .filter(
        (unit) =>
          unit.status === "on_map" && unit.role === "hegemony" && unit.planetId === planet.id,
      )
      .map((unit) => ({
        unitId: unit.id,
        spaceCombat: Object.hasOwn(state.unitTemplates, unit.templateId)
          ? state.unitTemplates[unit.templateId]!.spaceCombat
          : 0,
        isIntercepting: false,
      })),
  });
  if (!profile.consumesRng) {
    return { state, detected: false };
  }
  if (transport === undefined) {
    throw new Error(
      "HQ relocation arrival can be detected: supply relocationTransport or relocationArrivalDetected.",
    );
  }
  const draw = rollDieRouted(state.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
  const { outcome } = resolveOrbitalDetectionRoll(
    profile,
    draw.value,
    state.ruleset.tableOverrides,
  );
  return { state: { ...state, rng: draw.next }, detected: outcome !== "U" };
}

function finalizeImmediateVictoryIfTriggered(
  state: GalacticState,
  beats: readonly PresentationBeat[],
): GalacticStepResult {
  if (state.outcome !== null || state.stage === "game_over") {
    return { state, beats };
  }
  const immediateOutcome = evaluateGalacticVictory(state, "immediate");
  if (immediateOutcome === null) {
    return { state, beats };
  }
  const terminalState: GalacticState = {
    ...state,
    stage: "game_over",
    outcome: immediateOutcome,
  };
  const beatRes = appendPresentationBeat(terminalState, {
    kind: "galactic.victory_achieved",
    actorRole: immediateOutcome.winner === "none" ? null : immediateOutcome.winner,
    procedureRoot: "galactic.victory",
    summary: `${immediateOutcome.winner} won immediately via "${immediateOutcome.reason}" on Turn ${immediateOutcome.turn}.`,
    detail: {
      winner: immediateOutcome.winner,
      reason: immediateOutcome.reason,
      insurgentTerritorialVp: immediateOutcome.insurgentTerritorialVp,
      territorialThreshold: immediateOutcome.territorialThreshold,
    },
  });
  return { state: beatRes.state, beats: [...beats, beatRes.beat] };
}

// ============================================================================
// 1. Five-Stage Galactic Setup (`galactic.setupDeploy` Stages 4 & 5)
// ============================================================================

export function validateSetupDeploy(
  state: GalacticState,
  action: SetupDeployAction,
): GalacticValidationResult {
  const expectedRole =
    state.setupStage === "setup_deploy_hegemony"
      ? "hegemony"
      : state.setupStage === "setup_deploy_insurgent"
        ? "insurgent"
        : null;

  if (expectedRole === null) {
    return {
      valid: false,
      reason: `galactic.setupDeploy is not valid during setup stage "${state.setupStage}".`,
    };
  }
  if (action.role !== expectedRole) {
    return {
      valid: false,
      reason: `Expected setup deployment for "${expectedRole}", received "${action.role}".`,
    };
  }

  const poolCounts = new Map<UnitTemplateId, number>();
  const environArrivals = new Map<EnvironId, number>();
  const existingByEnviron = new Map<EnvironId, number>();
  for (const u of action.unitPlacements) {
    if (!Object.hasOwn(state.unitTemplates, u.unitTemplateId)) {
      return { valid: false, reason: `Unknown unit template "${u.unitTemplateId}".` };
    }
    const tpl = state.unitTemplates[u.unitTemplateId]!;
    if (tpl.role !== action.role) {
      return { valid: false, reason: `Invalid unit template "${u.unitTemplateId}" for ${action.role}.` };
    }
    const nextUsed = (poolCounts.get(u.unitTemplateId) ?? 0) + 1;
    const available = Object.hasOwn(state.unitPool, u.unitTemplateId)
      ? state.unitPool[u.unitTemplateId]!
      : 0;
    if (nextUsed > available) {
      return {
        valid: false,
        reason: `Setup deployment exceeds available force pool for "${u.unitTemplateId}" (${nextUsed} > ${available}).`,
      };
    }
    poolCounts.set(u.unitTemplateId, nextUsed);

    const planet = Object.hasOwn(state.planets, u.planetId)
      ? state.planets[u.planetId]
      : undefined;
    const env = Object.hasOwn(state.environs, u.environId)
      ? state.environs[u.environId]
      : undefined;
    if (
      planet === undefined ||
      planet.politicalState === "destroyed" ||
      env === undefined ||
      env.planetId !== planet.id ||
      env.devastated
    ) {
      return { valid: false, reason: `Invalid placement location "${u.planetId}/${u.environId}".` };
    }
    if (env.size !== undefined) {
      let existing = existingByEnviron.get(u.environId);
      if (existing === undefined) {
        existing = 0;
        for (const existingUnit of Object.values(state.units)) {
          if (
            existingUnit.status === "on_map" &&
            existingUnit.role === action.role &&
            existingUnit.environId === u.environId
          ) {
            existing += 1;
          }
        }
        existingByEnviron.set(u.environId, existing);
      }
      const arrivals = (environArrivals.get(u.environId) ?? 0) + 1;
      if (existing + arrivals > env.size) {
        return {
          valid: false,
          reason: `Setup deployment exceeds environ "${u.environId}" stacking capacity (${existing + arrivals} > ${env.size}).`,
        };
      }
      environArrivals.set(u.environId, arrivals);
    }
  }

  for (const opPlacement of action.operativePlacements) {
    const op = Object.hasOwn(state.operatives, opPlacement.operativeId)
      ? state.operatives[opPlacement.operativeId]
      : undefined;
    if (op === undefined || op.role !== action.role) {
      return { valid: false, reason: `Invalid operative "${opPlacement.operativeId}" for ${action.role}.` };
    }
    const planet = Object.hasOwn(state.planets, opPlacement.planetId)
      ? state.planets[opPlacement.planetId]
      : undefined;
    const env = Object.hasOwn(state.environs, opPlacement.environId)
      ? state.environs[opPlacement.environId]
      : undefined;
    if (planet === undefined || env === undefined || env.planetId !== planet.id) {
      return { valid: false, reason: `Invalid operative location "${opPlacement.planetId}/${opPlacement.environId}".` };
    }
  }

  return { valid: true };
}

export function applySetupDeploy(
  state: GalacticState,
  action: SetupDeployAction,
): GalacticStepResult {
  const validation = validateSetupDeploy(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  let nextUnitSeq = state.nextUnitSeq;
  const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
  const updatedPool = { ...state.unitPool };
  const updatedOperatives: Record<EntityId, GalacticOperativeState> = { ...state.operatives };

  for (const u of action.unitPlacements) {
    const planet = state.planets[u.planetId]!;
    const unitId = `gal-unit-${nextUnitSeq}`;
    nextUnitSeq += 1;
    updatedUnits[unitId] = {
      id: unitId,
      templateId: u.unitTemplateId,
      role: action.role,
      provinceId: planet.provinceId,
      planetId: planet.id,
      environId: u.environId,
      status: "on_map",
      revealed: false,
    };
    if (Object.hasOwn(updatedPool, u.unitTemplateId) && updatedPool[u.unitTemplateId]! > 0) {
      updatedPool[u.unitTemplateId] = updatedPool[u.unitTemplateId]! - 1;
    }
  }

  for (const opPlacement of action.operativePlacements) {
    const op = updatedOperatives[opPlacement.operativeId]!;
    updatedOperatives[op.id] = {
      ...op,
      planetId: opPlacement.planetId,
      environId: opPlacement.environId,
      lane: "mission_stack",
    };
  }

  const finishedSetup = action.role === "insurgent";
  const countNonReserve = (role: "hegemony" | "insurgent"): number =>
    Object.values(updatedOperatives).filter(
      (op) => op.role === role && op.lane !== "eliminated" && op.lane !== "reserve",
    ).length;
  const startingOperativeCountByRole = {
    hegemony:
      action.role === "hegemony"
        ? countNonReserve("hegemony")
        : (state.startingOperativeCountByRole?.hegemony ?? countNonReserve("hegemony")),
    insurgent:
      action.role === "insurgent"
        ? countNonReserve("insurgent")
        : (state.startingOperativeCountByRole?.insurgent ?? countNonReserve("insurgent")),
  };
  const deployedPlanetIds = new Set(action.unitPlacements.map((u) => u.planetId));
  const nextPlanets =
    deployedPlanetIds.size > 0
      ? recomputeGalacticPlanetsControl(state.planets, updatedUnits, state.ruleset, deployedPlanetIds)
      : state.planets;
  const nextState: GalacticState = {
    ...state,
    planets: nextPlanets,
    units: updatedUnits,
    unitPool: updatedPool,
    operatives: updatedOperatives,
    startingOperativeCountByRole,
    nextUnitSeq,
    setupStage: finishedSetup ? "complete" : "setup_deploy_insurgent",
    stage: finishedSetup ? "galactic_event" : "setup",
    activeRole: finishedSetup ? "hegemony" : "insurgent",
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.setup_deployed",
    actorRole: action.role,
    procedureRoot: "galactic.setup",
    summary: `${action.role} completed initial Galactic setup deployment (${action.unitPlacements.length} units, ${action.operativePlacements.length} operatives).`,
    detail: {
      role: action.role,
      setupComplete: finishedSetup,
    },
  });

  return { state: withBeat, beats: [beat] };
}

// ============================================================================
// 2. Stage 1: Non-Recycling Public Galactic Event (`PresentationBeat` only)
// ============================================================================

/**
 * Draws the top non-recycling Galactic Event card and emits a public, non-blocking
 * `PresentationBeat` (NEVER opens a blocking `DecisionKind`).
 * Advances FSM into Stage 2 (`resource_administration`), skipping taxation on Turn 1.
 */
export function resolveGalacticEventStage(
  state: GalacticState,
  options?: GalacticEventChoiceOptions,
): GalacticStepResult {
  if (state.stage !== "galactic_event") {
    throw new Error(`Cannot resolve Galactic Event stage from stage "${state.stage}".`);
  }

  const [topId, ...restPile] = state.galacticEvents.drawPile;
  const beats: PresentationBeat[] = [];
  let activeEvents = state.galacticEvents.activeEvents;
  let resolvedEventIds = state.galacticEvents.resolvedEventIds;

  let nextState: GalacticState = {
    ...state,
    stage: "galactic_event",
    subPhase: "start",
    activeRole: "hegemony",
  };
  nextState = expireGalacticOperativeStatModifiers(nextState, {
    expirePhase: true,
    nextPhase: "start",
  });

  if (topId !== undefined) {
    const def = state.galacticEvents.catalog[topId];
    if (def !== undefined) {
      let appliedEffectKinds: readonly string[] = [];
      let eliminatedUnits: readonly unknown[] = [];
      if (def.duration === "immediate") {
        // Execute immediate declarative effects BEFORE marking the event resolved.
        const scope = buildEventChoiceScope(
          def.id,
          resolveStageEventOptions("galactic_event", options),
        );
        const exec = executeGalacticEventEffects(nextState, def, scope);
        nextState = exec.state;
        appliedEffectKinds = exec.appliedEffectKinds;
        eliminatedUnits = exec.eliminatedUnits ?? [];
        resolvedEventIds = [...nextState.galacticEvents.resolvedEventIds, def.id];
        activeEvents = nextState.galacticEvents.activeEvents;
      } else {
        const record: ActiveGalacticEventRecord = Object.freeze({
          eventId: def.id,
          name: def.name,
          duration: def.duration,
          drawnOnTurn: state.turn,
          targetPhase: def.targetPhase,
        });
        activeEvents = [...activeEvents, record];
      }

      nextState = {
        ...nextState,
        galacticEvents: {
          ...nextState.galacticEvents,
          drawPile: restPile,
          activeEvents,
          resolvedEventIds,
        },
      };

      const beatRes = appendPresentationBeat(nextState, {
        kind: "galactic.event_disclosed",
        actorRole: null,
        procedureRoot: "galactic.event_stage",
        summary: `Galactic Event "${def.name}" (${def.duration}) drawn for Turn ${state.turn}.`,
        detail: {
          eventId: def.id,
          name: def.name,
          duration: def.duration,
          targetPhase: def.targetPhase,
          visibility: "public",
          blockingDecision: false,
          remainingDeckCount: restPile.length,
          appliedEffectKinds,
          eliminatedUnits,
        },
        patches: [makePatch("galactic_event_active", [def.id])],
      });
      nextState = beatRes.state;
      beats.push(beatRes.beat);
    }
  } else {
    const beatRes = appendPresentationBeat(nextState, {
      kind: "galactic.event_deck_empty",
      actorRole: null,
      procedureRoot: "galactic.event_stage",
      summary: `Galactic Event deck is empty on Turn ${state.turn} (non-recycling).`,
      detail: { blockingDecision: false, remainingDeckCount: 0 },
    });
    nextState = beatRes.state;
    beats.push(beatRes.beat);
  }

  const immediateWinCheck = finalizeImmediateVictoryIfTriggered(nextState, beats);
  if (immediateWinCheck.state.stage === "game_over") {
    return immediateWinCheck;
  }

  // Trigger any active duration-based Galactic Events targeting `galactic_event` before leaving Stage 1.
  const galacticEventRes = applyActiveGalacticEventsForPhase(
    immediateWinCheck.state,
    "galactic_event",
    resolveStageEventOptions("galactic_event", options),
  );
  const postGalacticEventCheck = finalizeImmediateVictoryIfTriggered(galacticEventRes.state, [
    ...immediateWinCheck.beats,
    ...galacticEventRes.beats,
  ]);
  if (postGalacticEventCheck.state.stage === "game_over") {
    return postGalacticEventCheck;
  }

  let adminState: GalacticState = {
    ...postGalacticEventCheck.state,
    stage: "resource_administration",
    subPhase: "start",
    activeRole: "hegemony",
    // Taxation is strictly excluded on Turn 1; start directly at upkeep on Turn 1.
    resourceAdminSubStage: state.turn === 1 ? "upkeep" : "taxation",
    upkeepCompletedThisTurn: false,
    purchaseCompletedByRole: { hegemony: false, insurgent: false },
    pdbPostureCompletedByRole: { hegemony: false, insurgent: false },
  };
  adminState = expireGalacticOperativeStatModifiers(adminState, {
    expirePhase: false,
    nextStage: "resource_administration",
    nextPhase: "start",
  });

  // Trigger any active duration-based Galactic Events targeting `resource_administration`.
  const adminEventRes = applyActiveGalacticEventsForPhase(
    adminState,
    "resource_administration",
    resolveStageEventOptions("resource_administration", options),
  );
  const entered = finalizeImmediateVictoryIfTriggered(adminEventRes.state, [
    ...postGalacticEventCheck.beats,
    ...adminEventRes.beats,
  ]);
  if (
    entered.state.stage === "resource_administration" &&
    entered.state.resourceAdminSubStage === "taxation" &&
    !hasTaxableScheduledProvince(entered.state)
  ) {
    const skipped = skipUnavailableTaxation(entered.state);
    return { state: skipped.state, beats: [...entered.beats, ...skipped.beats] };
  }
  return entered;
}

/**
 * Explicit transition from `taxation` to `upkeep` ONLY when taxation is legally unavailable
 * (Turn 1 exclusion or scheduled province's Provincial Capital is lost).
 */
export function skipUnavailableTaxation(state: GalacticState): GalacticStepResult {
  if (state.stage !== "resource_administration" || state.resourceAdminSubStage !== "taxation") {
    throw new Error("skipUnavailableTaxation is only valid during the taxation sub-stage.");
  }
  if (hasTaxableScheduledProvince(state)) {
    throw new Error(
      `Cannot skip taxation on Turn ${state.turn}: a scheduled province is legally taxable.`,
    );
  }
  const nextState: GalacticState = {
    ...state,
    resourceAdminSubStage: "upkeep",
  };
  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.taxation_skipped",
    actorRole: "hegemony",
    procedureRoot: "galactic.resource_administration",
    summary: `Turn ${state.turn}: Taxation legally unavailable; advancing to compulsory upkeep.`,
    detail: { turn: state.turn },
  });
  return { state: withBeat, beats: [beat] };
}

/**
 * Transitions from Resource Administration into Stage 3 (Strategic Assignment Stage).
 */
export function finishResourceAdministrationStage(
  state: GalacticState,
  options?: GalacticEventChoiceOptions,
): GalacticStepResult {
  if (state.stage !== "resource_administration") {
    throw new Error(`Cannot finish Resource Administration from stage "${state.stage}".`);
  }
  if (!state.upkeepCompletedThisTurn) {
    throw new Error("Compulsory upkeep must be resolved before exiting Resource Administration.");
  }
  if (state.resourceAdminSubStage !== "done") {
    throw new Error(
      "Both roles must complete (or skip) purchases and PDB posture before exiting Resource Administration.",
    );
  }

  const nextState: GalacticState = {
    ...state,
    stage: "strategic_assignment",
    activeRole: "hegemony",
    resourceAdminSubStage: "done",
  };
  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.stage_advanced",
    actorRole: "hegemony",
    procedureRoot: "galactic.fsm",
    summary: `Turn ${state.turn}: Entered Strategic Assignment Stage.`,
    detail: { from: "resource_administration", to: "strategic_assignment" },
  });
  const phaseEvents = applyActiveGalacticEventsForPhase(
    clearPhaseDisabledOperatives(withBeat),
    "strategic_assignment",
    options,
  );
  return finalizeImmediateVictoryIfTriggered(phaseEvents.state, [beat, ...phaseEvents.beats]);
}

// ============================================================================
// 3. Four-Player-Turn Progression & PT2 / PT4 Checkpoints
// ============================================================================

/**
 * Decrements HQ relocation cooldown by 1 (clamped at 0).
 */
function decrementHqCooldown(state: GalacticState): GalacticState {
  if (state.hq.cooldownRemainingPlayerTurns <= 0) {
    return state;
  }
  return {
    ...state,
    hq: {
      ...state.hq,
      cooldownRemainingPlayerTurns: state.hq.cooldownRemainingPlayerTurns - 1,
    },
  };
}

/**
 * Clears per-Player-Turn transient disturbance flags, phase-duration disables, and pending resource thefts.
 */
function clearPlayerTurnTransientFlags(
  state: GalacticState,
  options?: {
    readonly expiredSourceIds?: ReadonlySet<EntityId>;
    readonly nextTurn?: number;
    readonly nextStage?: GalacticStage;
    readonly nextPhase?: string;
  },
): GalacticState {
  const updatedOperatives: Record<EntityId, GalacticOperativeState> = {};
  for (const [id, op] of Object.entries(state.operatives)) {
    updatedOperatives[id] = {
      ...op,
      disturbedThisTurn: false,
      ...(op.healingConsumedThisTurn === true ? { healingConsumedThisTurn: false } : {}),
      ...(op.disabledUntilPhaseEnd === true
        ? { disabled: false, disabledUntilPhaseEnd: false }
        : {}),
    };
  }
  let updatedEnvirons = state.environs;
  let environsChanged = false;
  const nextEnvirons: Record<EnvironId, GalacticEnvironState> = {};
  for (const [eid, env] of Object.entries(state.environs)) {
    if (env.missionPhaseFlags !== undefined) {
      environsChanged = true;
      const { missionPhaseFlags: _expired, ...rest } = env;
      nextEnvirons[eid] = rest;
    } else {
      nextEnvirons[eid] = env;
    }
  }
  if (environsChanged) {
    updatedEnvirons = nextEnvirons;
  }

  return expireGalacticOperativeStatModifiers(
    {
      ...state,
      environs: updatedEnvirons,
      operatives: updatedOperatives,
      atrocityOpportunity: {
        active: false,
        triggerRole: null,
        planetId: null,
        environId: null,
        usedThisOpportunity: false,
      },
      pendingResourceTheft: null,
      pendingQuestioningResolution: null,
      pendingOrbitalStrike: null,
      pendingSpecialQuest: null,
    },
    {
      expirePhase: true,
      ...(options?.expiredSourceIds !== undefined
        ? { expiredSourceIds: options.expiredSourceIds }
        : {}),
      ...(options?.nextTurn !== undefined ? { nextTurn: options.nextTurn } : {}),
      ...(options?.nextStage !== undefined ? { nextStage: options.nextStage } : {}),
      ...(options?.nextPhase !== undefined ? { nextPhase: options.nextPhase } : {}),
    },
  );
}

/**
 * Ends an Insurgent Player Turn (PT1 -> PT2, or PT3 -> PT4):
 * - Increments monotonic `playerTurnOrdinal`.
 * - Decrements HQ cooldown by 1 at end of Player Turn.
 * - Advances `turnSlot` (`1 -> 2` or `3 -> 4`) and switches `activeRole` to `"hegemony"`.
 */
export function finishInsurgentPlayerTurn(
  state: GalacticState,
  options?: GalacticEventChoiceOptions,
): GalacticStepResult {
  if (state.stage !== "pt1_insurgent" && state.stage !== "pt3_insurgent") {
    throw new Error(`Cannot finish Insurgent Player Turn from stage "${state.stage}".`);
  }
  assertNoPendingSecretResolution(state);

  const nextStage = state.stage === "pt1_insurgent" ? "pt2_hegemony" : "pt4_hegemony";
  const nextTurnSlot = state.stage === "pt1_insurgent" ? 2 : 4;

  let nextState = decrementHqCooldown(
    clearPlayerTurnTransientFlags(state, { nextTurn: state.turn, nextStage, nextPhase: "start" }),
  );
  nextState = {
    ...nextState,
    stage: nextStage,
    turnSlot: nextTurnSlot,
    playerTurnOrdinal: state.playerTurnOrdinal + 1,
    activeRole: "hegemony",
    subPhase: "start",
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.player_turn_advanced",
    actorRole: "hegemony",
    procedureRoot: "galactic.fsm",
    summary: `Turn ${nextState.turn} PT${nextTurnSlot} (ordinal #${nextState.playerTurnOrdinal}): Hegemony Player Turn.`,
    detail: {
      turn: nextState.turn,
      turnSlot: nextTurnSlot,
      playerTurnOrdinal: nextState.playerTurnOrdinal,
      activeRole: "hegemony",
    },
  });

  const placedWithheld = placeGalacticWithheldUnits(withBeat, "hegemony");
  const phaseEvents = applyActiveGalacticEventsForPhase(
    placedWithheld.state,
    [nextStage, "player_turn", "movement"],
    options,
  );
  return finalizeImmediateVictoryIfTriggered(phaseEvents.state, [
    beat,
    ...placedWithheld.beats,
    ...phaseEvents.beats,
  ]);
}

/**
 * Executes the PT2 Mid-Turn Checkpoint or PT4 End-of-Turn Checkpoint in STRICT sub-step order:
 * 1. `relocation_recheck` — `relocatable_extension` destination recheck & completion hook
 * 2. `control_and_cleanup` — control conversion, suppression cleanup, and (on PT4) `until_game_turn_end` Galactic Event expiry
 * 3. `victory_evaluation` — Galactic `VictoryConditionAST` evaluation (`end_of_hegemony_player_turn` / `end_of_game_turn`)
 * 4. `cooldown_decrement` — cooldown decrement by 1
 * -> On PT2: advances to PT3 (`turnSlot: 3`, `playerTurnOrdinal + 1`).
 * -> On PT4: advances to next Game Turn (`turn + 1`, `stage: "galactic_event"`, `turnSlot: 1`, `playerTurnOrdinal + 1`).
 */
export function runHegemonyCheckpoint(
  state: GalacticState,
  options?: GalacticEventChoiceOptions & {
    readonly relocationRecheckHook?: RelocationRecheckHook;
    /** Arrival result already rolled by the host; takes precedence over `relocationTransport`. */
    readonly relocationArrivalDetected?: boolean;
    readonly relocationTransport?: GalacticRelocationTransport;
  },
): GalacticStepResult {
  const isMidTurn = state.stage === "pt2_hegemony" || state.stage === "mid_turn_checkpoint";
  const isEndOfTurn = state.stage === "pt4_hegemony" || state.stage === "end_of_turn_checkpoint";

  if (!isMidTurn && !isEndOfTurn) {
    throw new Error(`Cannot run Hegemony checkpoint from stage "${state.stage}".`);
  }

  const beats: PresentationBeat[] = [];
  const executedSubSteps: GalacticCheckpointSubStep[] = [];
  let current: GalacticState = {
    ...state,
    stage: isMidTurn ? "mid_turn_checkpoint" : "end_of_turn_checkpoint",
  };

  // Sub-step 1: `relocation_recheck`
  executedSubSteps.push("relocation_recheck");
  if (options?.relocationRecheckHook !== undefined) {
    const recheckRes = options.relocationRecheckHook(current);
    current = recheckRes.state;
    beats.push(...recheckRes.beats);
  } else if (
    current.hq.mode === "relocatable_extension" &&
    current.hq.inTransitDestinationEnvironId !== null &&
    current.hq.inTransitDestinationPlanetId !== null
  ) {
    // Default hook completion revalidates destination planet, environ membership, devastation,
    // HQ eligibility, and absence of occupying Hegemony military units.
    const destPlanetId = current.hq.inTransitDestinationPlanetId;
    const destEnvironId = current.hq.inTransitDestinationEnvironId;
    const destPlanet = current.planets[destPlanetId];
    const destEnviron = current.environs[destEnvironId];
    const destinationOccupiedByHegemony = Object.values(current.units).some(
      (unit) =>
        unit.status === "on_map" &&
        unit.role === "hegemony" &&
        unit.environId === destEnvironId,
    );
    const destinationValid =
      destPlanet !== undefined &&
      destEnviron !== undefined &&
      destEnviron.planetId === destPlanet.id &&
      !destEnviron.devastated &&
      destEnviron.isHqEligible &&
      isPlanetHqEligible(current, destPlanet.id) &&
      !destinationOccupiedByHegemony;

    if (destinationValid) {
      const departureDetected = Boolean(current.hq.relocationDepartureDetected);
      let arrivalDetected: boolean;
      if (options?.relocationArrivalDetected !== undefined) {
        arrivalDetected = options.relocationArrivalDetected;
      } else {
        const roll = rollRelocationArrivalDetection(
          current,
          destPlanet,
          options?.relocationTransport,
        );
        current = roll.state;
        arrivalDetected = roll.detected;
      }
      const wasRevealed = current.hq.revealed;
      const anyDetection = departureDetected || arrivalDetected;
      const nextRevealed = wasRevealed && anyDetection;
      current = {
        ...current,
        hq: {
          ...current.hq,
          locationEnvironId: destEnvironId,
          locationPlanetId: destPlanetId,
          inTransitDestinationEnvironId: null,
          inTransitDestinationPlanetId: null,
          relocationDepartureDetected: false,
          revealed: nextRevealed,
        },
      };
      if (arrivalDetected) {
        const arrivalBeat = appendPresentationBeat(current, {
          kind: "detected_transport_arrival",
          actorRole: "hegemony",
          procedureRoot: "galactic.checkpoint",
          summary: `Detected transport arrival at ${destPlanetId}, T${current.turn}`,
          detail: {
            planetId: destPlanetId,
            turn: current.turn,
            playerTurnOrdinal: current.playerTurnOrdinal,
          },
          patches: [makePatch("transport_arrival_detected", [destPlanetId])],
        });
        current = arrivalBeat.state;
        beats.push(arrivalBeat.beat);
      }
      if (wasRevealed && anyDetection) {
        const confirmBeat = appendPresentationBeat(current, {
          kind: "hq.relocation_confirmed",
          actorRole: "hegemony",
          procedureRoot: "galactic.checkpoint",
          summary: `HQ confirmed at ${destEnvironId}, T${current.turn}`,
          detail: {
            environId: destEnvironId,
            planetId: destPlanetId,
            departureDetected,
            arrivalDetected,
          },
          patches: [makePatch("hq_revealed", [destPlanetId])],
        });
        current = confirmBeat.state;
        beats.push(confirmBeat.beat);
      }
    } else {
      // Failed destination recheck retains origin, cancels transit, and replaces remaining
      // cooldown with the Tier 3 interruption cooldown (4 Player Turns or override) strictly
      // BEFORE Sub-step 4's -1 decrement (leaving 3 remaining for default 4).
      const interruptionCooldown =
        current.ruleset.hqRelocationInterruptionCooldownPlayerTurns ?? 4;
      current = {
        ...current,
        hq: {
          ...current.hq,
          inTransitDestinationEnvironId: null,
          inTransitDestinationPlanetId: null,
          relocationDepartureDetected: false,
          cooldownRemainingPlayerTurns: interruptionCooldown,
        },
      };
    }
  }

  // Sub-step 2: `control_and_cleanup`
  executedSubSteps.push("control_and_cleanup");
  current = clearPhaseDisabledOperatives(current);
  const checkpointStage: GalacticStage = isMidTurn
    ? "mid_turn_checkpoint"
    : "end_of_turn_checkpoint";
  const eventChoiceOptions: GalacticEventChoiceOptions | undefined =
    options?.chosenOptionIdByEventId !== undefined ||
    options?.chosenUnitIdsByEventId !== undefined ||
    options?.chosenOperativeIdsByEventId !== undefined ||
    options?.chosenPossessionIdsByEventId !== undefined ||
    options?.chosenStatByEventId !== undefined ||
    options?.byStage !== undefined
      ? {
          ...(options.chosenOptionIdByEventId !== undefined
            ? { chosenOptionIdByEventId: options.chosenOptionIdByEventId }
            : {}),
          ...(options.chosenUnitIdsByEventId !== undefined
            ? { chosenUnitIdsByEventId: options.chosenUnitIdsByEventId }
            : {}),
          ...(options.chosenOperativeIdsByEventId !== undefined
            ? { chosenOperativeIdsByEventId: options.chosenOperativeIdsByEventId }
            : {}),
          ...(options.chosenPossessionIdsByEventId !== undefined
            ? { chosenPossessionIdsByEventId: options.chosenPossessionIdsByEventId }
            : {}),
          ...(options.chosenStatByEventId !== undefined
            ? { chosenStatByEventId: options.chosenStatByEventId }
            : {}),
          ...(options.byStage !== undefined ? { byStage: options.byStage } : {}),
        }
      : undefined;
  const checkpointEventRes = applyActiveGalacticEventsForPhase(
    current,
    [checkpointStage, "checkpoint"],
    resolveStageEventOptions(checkpointStage, eventChoiceOptions),
  );
  current = checkpointEventRes.state;
  beats.push(...checkpointEventRes.beats);

  const updatedPlanets: Record<PlanetId, GalacticPlanetState> = {};
  for (const [pid, planet] of Object.entries(current.planets)) {
    const suppressionExpired =
      isEndOfTurn && planet.suppressedUntilTurn !== null && current.turn >= planet.suppressedUntilTurn;

    let nextControlState = planet.controlState;
    let nextActualController = planet.actualController;

    if (planet.politicalState !== "destroyed") {
      let hasHegemonyMil = false;
      let hasInsurgentMil = false;
      for (const unit of Object.values(current.units)) {
        if (unit.status !== "on_map" || unit.planetId !== pid) {
          continue;
        }
        if (unit.role === "hegemony") hasHegemonyMil = true;
        if (unit.role === "insurgent") hasInsurgentMil = true;
      }
      const presence = classifyMilitaryPresence(hasHegemonyMil, hasInsurgentMil);
      const cell = lookupPlanetControlCell(
        planet.controlState,
        planet.pdbStatus,
        presence,
        current.ruleset,
      );

      if (cell.note1InterphaseToInsurgent) {
        nextControlState = "insurgent_controlled";
        nextActualController = lookupPlanetControlCell(
          "insurgent_controlled",
          planet.pdbStatus,
          presence,
          current.ruleset,
        ).actualController;
      } else if (
        cell.note3InstantHegemonyControl ||
        (planet.controlState === "rebellion_stopped" && cell.actualController === "hegemony")
      ) {
        nextControlState = "hegemony_controlled";
        nextActualController = lookupPlanetControlCell(
          "hegemony_controlled",
          planet.pdbStatus,
          presence,
          current.ruleset,
        ).actualController;
      } else {
        nextActualController = cell.actualController;
      }
    }

    updatedPlanets[pid] = {
      ...planet,
      controlState: nextControlState,
      actualController: nextActualController,
      suppressedUntilTurn: suppressionExpired ? null : planet.suppressedUntilTurn,
      ...(isEndOfTurn && (planet.effectivePdbLevelDelta ?? 0) !== 0
        ? { effectivePdbLevelDelta: 0 }
        : {}),
    };
  }

  // Expire `until_game_turn_end` Galactic Events strictly at PT4 End-of-Turn Checkpoint.
  // `permanent` Galactic Events persist across turns.
  let nextGalacticEvents = current.galacticEvents;
  let expiredEventIdsSet: ReadonlySet<EntityId> | undefined;
  if (isEndOfTurn) {
    const remainingActive: ActiveGalacticEventRecord[] = [];
    const newlyExpiredIds: EntityId[] = [];
    for (const ev of current.galacticEvents.activeEvents) {
      if (ev.duration === "until_game_turn_end") {
        newlyExpiredIds.push(ev.eventId);
      } else {
        remainingActive.push(ev);
      }
    }
    const expiredSet = new Set(newlyExpiredIds);
    expiredEventIdsSet = expiredSet;
    const remainingModifiers =
      current.galacticEvents.activeEventModifiers?.filter((m) => !expiredSet.has(m.eventId));
    nextGalacticEvents = {
      ...current.galacticEvents,
      activeEvents: remainingActive,
      resolvedEventIds: [...current.galacticEvents.resolvedEventIds, ...newlyExpiredIds],
      ...(remainingModifiers !== undefined ? { activeEventModifiers: remainingModifiers } : {}),
    };
  }

  const updatedEnvirons: Record<EnvironId, GalacticEnvironState> = {};
  for (const [eid, env] of Object.entries(current.environs)) {
    const environSuppressionExpired =
      isEndOfTurn &&
      !env.devastated &&
      env.suppressed &&
      env.suppressedUntilTurn !== undefined &&
      env.suppressedUntilTurn !== null &&
      current.turn >= env.suppressedUntilTurn;
    updatedEnvirons[eid] = environSuppressionExpired
      ? { ...env, suppressed: false, suppressedUntilTurn: null }
      : env;
  }

  let updatedUnits = current.units;
  if (isEndOfTurn) {
    let unitsChanged = false;
    const nextUnits: Record<UnitId, GalacticUnitState> = {};
    for (const [uid, unit] of Object.entries(current.units)) {
      if (unit.revealedUntilTurnEnd === true) {
        unitsChanged = true;
        nextUnits[uid] = {
          ...unit,
          revealed: false,
          revealedUntilTurnEnd: false,
        };
      } else {
        nextUnits[uid] = unit;
      }
    }
    if (unitsChanged) {
      updatedUnits = nextUnits;
    }
  }

  current = enforceGalacticCampRemovalForPlanets(
    clearPlayerTurnTransientFlags(
      {
        ...current,
        planets: updatedPlanets,
        environs: updatedEnvirons,
        units: updatedUnits,
        galacticEvents: nextGalacticEvents,
      },
      {
        ...(expiredEventIdsSet !== undefined ? { expiredSourceIds: expiredEventIdsSet } : {}),
        nextTurn: isEndOfTurn ? current.turn + 1 : current.turn,
        nextStage: isEndOfTurn ? "galactic_event" : "pt3_insurgent",
        nextPhase: "start",
      },
    ),
    Object.keys(current.planets),
  );

  // Sub-step 3: `victory_evaluation`
  executedSubSteps.push("victory_evaluation");
  const evalWindow = isEndOfTurn ? "end_of_game_turn" : "end_of_hegemony_player_turn";
  const victoryOutcome = evaluateGalacticVictory(current, evalWindow);

  // Sub-step 4: `cooldown_decrement`
  executedSubSteps.push("cooldown_decrement");
  current = decrementHqCooldown(current);

  const checkpointEntry = Object.freeze({
    turn: current.turn,
    turnSlot: current.turnSlot,
    subSteps: Object.freeze([...executedSubSteps]),
  });

  if (victoryOutcome !== null) {
    current = {
      ...current,
      stage: "game_over",
      outcome: victoryOutcome,
      checkpointLog: [...current.checkpointLog, checkpointEntry],
    };
    const beatRes = appendPresentationBeat(current, {
      kind: "galactic.victory_achieved",
      actorRole: victoryOutcome.winner === "none" ? null : victoryOutcome.winner,
      procedureRoot: "galactic.checkpoint",
      summary:
        victoryOutcome.winner === "none"
          ? `The Galactic match ended in a draw via "${victoryOutcome.reason}" on Turn ${victoryOutcome.turn}.`
          : `${victoryOutcome.winner} won the Galactic match via "${victoryOutcome.reason}" on Turn ${victoryOutcome.turn}.`,
      detail: {
        winner: victoryOutcome.winner,
        reason: victoryOutcome.reason,
        ...(victoryOutcome.ladderTier !== undefined
          ? { ladderTier: victoryOutcome.ladderTier }
          : {}),
        insurgentTerritorialVp: victoryOutcome.insurgentTerritorialVp,
        territorialThreshold: victoryOutcome.territorialThreshold,
        subSteps: executedSubSteps,
      },
    });
    return { state: beatRes.state, beats: [...beats, beatRes.beat] };
  }

  if (isMidTurn) {
    current = {
      ...current,
      stage: "pt3_insurgent",
      turnSlot: 3,
      playerTurnOrdinal: current.playerTurnOrdinal + 1,
      activeRole: "insurgent",
      subPhase: "start",
      checkpointLog: [...current.checkpointLog, checkpointEntry],
    };
    const beatRes = appendPresentationBeat(current, {
      kind: "galactic.mid_turn_checkpoint_complete",
      actorRole: null,
      procedureRoot: "galactic.checkpoint",
      summary: `Turn ${current.turn} Mid-Turn Checkpoint complete; advancing to PT3 (Insurgent, ordinal #${current.playerTurnOrdinal}).`,
      detail: {
        turn: current.turn,
        turnSlot: 3,
        playerTurnOrdinal: current.playerTurnOrdinal,
        subSteps: executedSubSteps,
      },
    });
    const placedWithheld = placeGalacticWithheldUnits(beatRes.state, "insurgent");
    const pt3Events = applyActiveGalacticEventsForPhase(
      placedWithheld.state,
      ["pt3_insurgent", "player_turn", "movement"],
      resolveStageEventOptions("pt3_insurgent", eventChoiceOptions),
    );
    return finalizeImmediateVictoryIfTriggered(pt3Events.state, [
      ...beats,
      beatRes.beat,
      ...placedWithheld.beats,
      ...pt3Events.beats,
    ]);
  }

  // End-of-Turn Checkpoint -> Advance Game Turn
  current = {
    ...current,
    turn: current.turn + 1,
    stage: "galactic_event",
    turnSlot: 1,
    playerTurnOrdinal: current.playerTurnOrdinal + 1,
    activeRole: "hegemony",
    subPhase: "start",
    upkeepCompletedThisTurn: false,
    purchaseCompletedByRole: { hegemony: false, insurgent: false },
    pdbPostureCompletedByRole: { hegemony: false, insurgent: false },
    resourceAdminSubStage: "taxation",
    checkpointLog: [...current.checkpointLog, checkpointEntry],
  };

  const beatRes = appendPresentationBeat(current, {
    kind: "galactic.end_of_turn_checkpoint_complete",
    actorRole: null,
    procedureRoot: "galactic.checkpoint",
    summary: `End-of-Turn Checkpoint complete; advancing to Game Turn ${current.turn} (ordinal #${current.playerTurnOrdinal}).`,
    detail: {
      turn: current.turn,
      turnSlot: 1,
      playerTurnOrdinal: current.playerTurnOrdinal,
      subSteps: executedSubSteps,
    },
  });

  return { state: beatRes.state, beats: [...beats, beatRes.beat] };
}

/**
 * Advances `subPhase` within the current Galactic stage, expiring phase-duration modifiers
 * on segment change and `until_next_same_segment` modifiers when their matching segment is reached.
 */
export function advanceGalacticSubPhase(
  state: GalacticState,
  nextSubPhase: string,
  options?: GalacticEventChoiceOptions,
): GalacticStepResult {
  assertNoPendingSecretResolution(state);
  const canonicalNextSubPhase = normalizeGalacticTargetPhase(nextSubPhase);
  const phaseChanged = nextSubPhase !== state.subPhase;
  const leavingMissionWindow =
    phaseChanged && canonicalNextSubPhase !== "missions";
  const transitioned: GalacticState = {
    ...state,
    subPhase: nextSubPhase,
    ...(leavingMissionWindow && state.atrocityOpportunity.active
      ? {
          atrocityOpportunity: {
            active: false,
            triggerRole: null,
            planetId: null,
            environId: null,
            usedThisOpportunity: false,
          },
        }
      : {}),
  };
  let nextState = phaseChanged
    ? clearPhaseDisabledOperatives(transitioned)
    : expireGalacticOperativeStatModifiers(transitioned, {
        expirePhase: false,
        nextTurn: state.turn,
        nextStage: state.stage,
        nextPhase: nextSubPhase,
      });
  const beatRes = appendPresentationBeat(nextState, {
    kind: "galactic.subphase_advanced",
    actorRole: state.activeRole,
    procedureRoot: "galactic.fsm",
    summary: `Turn ${state.turn} (${state.stage}): Advanced sub-phase from "${state.subPhase}" to "${nextSubPhase}".`,
    detail: {
      turn: state.turn,
      stage: state.stage,
      from: state.subPhase,
      to: nextSubPhase,
      canonicalTo: canonicalNextSubPhase,
    },
  });
  nextState = beatRes.state;
  const isPlayerTurnStage =
    nextState.stage === "pt1_insurgent" ||
    nextState.stage === "pt2_hegemony" ||
    nextState.stage === "pt3_insurgent" ||
    nextState.stage === "pt4_hegemony";
  const isMovementSubPhase = canonicalNextSubPhase === "movement";
  const placedWithheld =
    isPlayerTurnStage && isMovementSubPhase
      ? placeGalacticWithheldUnits(nextState, nextState.activeRole)
      : { state: nextState, beats: [] };
  const phaseEvents =
    nextSubPhase.length > 0
      ? applyActiveGalacticEventsForPhase(
          placedWithheld.state,
          [nextSubPhase, canonicalNextSubPhase],
          options,
        )
      : { state: placedWithheld.state, beats: [] };
  return finalizeImmediateVictoryIfTriggered(phaseEvents.state, [
    beatRes.beat,
    ...placedWithheld.beats,
    ...phaseEvents.beats,
  ]);
}
