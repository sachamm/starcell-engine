import type {
  RebellionCombatSequenceFrame,
  RebellionSpawnFrame,
} from "../../core/frames.js";
import type { EnvironId, PlanetId, UnitId, UnitTemplateId } from "../../core/ids.js";
import type {
  EnvironState,
  GameState,
  QueuedReinforcement,
  UnitState,
} from "../../core/state.js";
import type { FrameHandler, RuleContext } from "../contracts.js";
import {
  allocateEntityId,
  allocateFrameId,
  appendDomainEvent,
  findEnvironDef,
  findScenarioDef,
  findUnitTemplate,
  getOnMapUnitsInEnviron,
  makePrompt,
  requireBoard,
} from "./state-helpers.js";

/**
 * Computes rebellion spawn Force Points per Environ on `planetId`, honoring `popular_surge`:
 * - From `hegemony_controlled`: 1x resourceRating (or 2x in surged Environ if popular_surge active).
 * - From `rebellion_stopped`: 0 FP normally, or 1x all Environs if popular_surge active.
 */
export function computeRebellionEnvironFp(
  state: GameState,
  context: RuleContext,
  planetId: PlanetId,
): Readonly<Record<EnvironId, number>> {
  const board = requireBoard(state);
  const planet = board.planets[planetId];
  if (planet === undefined) {
    return {};
  }
  const surgeEnvironId = planet.popularSurgeEnvironId;
  const result: Record<EnvironId, number> = {};

  for (const envId of planet.environIds) {
    const envDef = findEnvironDef(context.campaign, envId);
    const res = envDef?.resourceRating ?? 0;
    if (planet.controlState === "rebellion_stopped") {
      result[envId] = surgeEnvironId !== null ? res : 0;
    } else {
      // hegemony_controlled (or already transitioning from hegemony_controlled)
      result[envId] = surgeEnvironId === envId ? res * 2 : res;
    }
  }
  return Object.freeze(result);
}

export type ExtendedRebellionSpawnFrame = RebellionSpawnFrame & {
  readonly fpByEnviron?: Readonly<Record<EnvironId, number>>;
};

/**
 * Handles `RebellionSpawnFrame` (SS-POL-06..07):
 * - Transitions planet to `rebellion` and removes any `insurgent_camp` on that planet.
 * - Queues any rebellion-triggered scenario reinforcements into `board.queuedReinforcements`.
 * - Prompts Insurgent for unit purchases per Environ (honoring `popular_surge` scaling).
 * - Places legal units matching Environ type up to stacking limit; excess units are
 *   stored with `status: "withheld"` and `originEnvironId` (never forfeited).
 * - Pushes `RebellionCombatSequenceFrame` if any Environ had units placed AND has Hegemony military.
 */
export const rebellionSpawnFrameHandler: FrameHandler<"rebellion_spawn"> = (
  state,
  frame,
  services,
  input,
) => {
  const board = requireBoard(state);
  const planet = board.planets[frame.planetId];
  if (planet === undefined) {
    return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
  }

  let nextState = state;
  let currentFrame: ExtendedRebellionSpawnFrame = frame as ExtendedRebellionSpawnFrame;

  // On initial entry: compute FP before flipping controlState, flip to rebellion, remove camps, queue reinforcements
  if (input.kind === "enter") {
    const fpByEnviron = computeRebellionEnvironFp(nextState, services.context, frame.planetId);

    // Transition planet to rebellion & clear any insurgent camps on this planet
    const nextEnvirons: Record<EnvironId, EnvironState> = { ...board.environs };
    for (const envId of planet.environIds) {
      const env = nextEnvirons[envId];
      if (env !== undefined && env.hasInsurgentCamp) {
        nextEnvirons[envId] = {
          ...env,
          hasInsurgentCamp: false,
          campUsableTurn: null,
        };
      }
    }

    // Queue any rebellion-triggered scenario reinforcements (single authoritative queue)
    const scenario = findScenarioDef(services.context.campaign, nextState.scenarioId);
    const newQueued: QueuedReinforcement[] = [...board.queuedReinforcements];
    let allocators = board.allocators;
    for (const r of scenario.reinforcements) {
      if (r.trigger.kind === "on_planet_enters_rebellion") {
        const allocated = allocateEntityId(
          { ...board, allocators },
          `reinf_reb_${r.role}`,
        );
        allocators = allocated.allocators;
        const totalCount = r.trigger.countPerOccurrence * r.count;
        const entry: QueuedReinforcement =
          r.alternateIfPdbRepairedUnitTemplateId !== undefined
            ? {
                id: allocated.entityId,
                role: r.role,
                unitTemplateId: r.unitTemplateId,
                count: totalCount,
                alternateIfPdbRepairedUnitTemplateId: r.alternateIfPdbRepairedUnitTemplateId,
                source: "rebellion",
              }
            : {
                id: allocated.entityId,
                role: r.role,
                unitTemplateId: r.unitTemplateId,
                count: totalCount,
                source: "rebellion",
              };
        newQueued.push(entry);
      }
    }

    nextState = {
      ...nextState,
      board: {
        ...board,
        allocators,
        planets: {
          ...board.planets,
          [frame.planetId]: {
            ...planet,
            controlState: "rebellion",
          },
        },
        environs: nextEnvirons,
        queuedReinforcements: newQueued,
      },
    };

    nextState = appendDomainEvent(nextState, {
      kind: "rebellion.started",
      actorRole: "insurgent",
      visibility: "public",
      payload: {
        planetId: frame.planetId,
        popularSurgeEnvironId: planet.popularSurgeEnvironId,
        fpByEnviron,
      },
    });

    // Filter to Environs with > 0 FP
    const nonZeroEnvirons = frame.remainingPlacementEnvironIds.filter(
      (envId) => (fpByEnviron[envId] ?? 0) > 0,
    );

    if (nonZeroEnvirons.length === 0) {
      const doneFrame: ExtendedRebellionSpawnFrame = {
        ...currentFrame,
        fpByEnviron,
        remainingPlacementEnvironIds: [],
      };
      return finishRebellionSpawn(nextState, doneFrame);
    }

    const firstEnvId = nonZeroEnvirons[0]!;
    const prompted = makePrompt(nextState, "insurgent", "rebellion.purchase", {
      planetId: frame.planetId,
      environId: firstEnvId,
      availableFp: fpByEnviron[firstEnvId] ?? 0,
      fpByEnviron,
    });
    const nextAwaitFrame: ExtendedRebellionSpawnFrame = {
      ...currentFrame,
      fpByEnviron,
      remainingPlacementEnvironIds: nonZeroEnvirons,
    };
    return {
      state: prompted.state,
      step: {
        kind: "await",
        frame: nextAwaitFrame,
        decision: { mode: "single", prompt: prompted.prompt },
      },
    };
  }

  // Handle `rebellion.purchase` action for current Environ
  if (input.kind === "action" && input.action.kind === "rebellion.purchase") {
    const currentEnvId = currentFrame.remainingPlacementEnvironIds[0];
    if (currentEnvId === undefined) {
      return finishRebellionSpawn(nextState, currentFrame);
    }
    const envDef = findEnvironDef(services.context.campaign, currentEnvId);
    if (envDef === undefined) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }

    // R2-P1-2: Strictly use server-computed fpByEnviron stored in frame; NEVER trust client-supplied availableFp
    const storedFpMap = currentFrame.fpByEnviron;
    const availableFp =
      storedFpMap !== undefined
        ? (storedFpMap[currentEnvId] ?? 0)
        : (computeRebellionEnvironFp(nextState, services.context, frame.planetId)[currentEnvId] ?? 0);

    const purchases =
      (input.action.payload["unitTemplateIds"] as readonly UnitTemplateId[] | undefined) ?? [];

    let spentFp = 0;
    for (const tplId of purchases) {
      const tpl = findUnitTemplate(services.context.campaign, tplId);
      if (
        tpl === undefined ||
        tpl.role !== "insurgent" ||
        (tpl.environAffinity !== undefined && tpl.environAffinity !== envDef.environType)
      ) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      spentFp += tpl.forcePointCost;
    }
    if (spentFp > availableFp) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }

    const newWithheld = [...currentFrame.withheldUnitIds];
    let placedCount = 0;
    let b = requireBoard(nextState);
    let currentOnMap = getOnMapUnitsInEnviron(b, currentEnvId, "insurgent").length;
    const nextUnits: Record<UnitId, UnitState> = { ...b.units };
    let allocators = b.allocators;

    for (const tplId of purchases) {
      const allocated = allocateEntityId({ ...b, allocators }, "unit_insurgent");
      allocators = allocated.allocators;
      const unitId = allocated.entityId as UnitId;
      const overStack = currentOnMap >= envDef.size;

      if (overStack) {
        nextUnits[unitId] = {
          id: unitId,
          templateId: tplId,
          role: "insurgent",
          environId: null,
          status: "withheld",
          originEnvironId: currentEnvId,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: true,
        };
        newWithheld.push(unitId);
      } else {
        nextUnits[unitId] = {
          id: unitId,
          templateId: tplId,
          role: "insurgent",
          environId: currentEnvId,
          status: "on_map",
          originEnvironId: currentEnvId,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: true,
        };
        currentOnMap += 1;
        placedCount += 1;
      }
    }

    nextState = {
      ...nextState,
      board: {
        ...b,
        allocators,
        units: nextUnits,
      },
    };

    const hegInEnv = getOnMapUnitsInEnviron(
      requireBoard(nextState),
      currentEnvId,
      "hegemony",
    );
    const nextCombatEnvs =
      placedCount > 0 && hegInEnv.length > 0
        ? [...currentFrame.placedCombatEnvironIds, currentEnvId]
        : currentFrame.placedCombatEnvironIds;

    const restEnvirons = currentFrame.remainingPlacementEnvironIds.slice(1);
    currentFrame = {
      ...currentFrame,
      remainingPlacementEnvironIds: restEnvirons,
      withheldUnitIds: newWithheld,
      placedCombatEnvironIds: nextCombatEnvs,
    };

    if (restEnvirons.length === 0) {
      return finishRebellionSpawn(nextState, currentFrame);
    }

    const nextEnvId = restEnvirons[0]!;
    const nextFp =
      currentFrame.fpByEnviron !== undefined
        ? (currentFrame.fpByEnviron[nextEnvId] ?? 0)
        : (computeRebellionEnvironFp(nextState, services.context, frame.planetId)[nextEnvId] ?? 0);
    const prompted = makePrompt(nextState, "insurgent", "rebellion.purchase", {
      planetId: frame.planetId,
      environId: nextEnvId,
      availableFp: nextFp,
      ...(currentFrame.fpByEnviron !== undefined ? { fpByEnviron: currentFrame.fpByEnviron } : {}),
    });
    return {
      state: prompted.state,
      step: {
        kind: "await",
        frame: currentFrame,
        decision: { mode: "single", prompt: prompted.prompt },
      },
    };
  }

  if (input.kind === "child_complete") {
    // Returning from RebellionCombatSequenceFrame
    return {
      state: nextState,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "rebellion_spawn",
          status: "completed",
          payload: {
            planetId: frame.planetId,
            withheldUnitIds: frame.withheldUnitIds,
            placedCombatEnvironIds: frame.placedCombatEnvironIds,
          },
        },
      },
    };
  }

  return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
};

function finishRebellionSpawn(
  state: GameState,
  frame: RebellionSpawnFrame,
): { readonly state: GameState; readonly step: ReturnType<FrameHandler<"rebellion_spawn">>["step"] } {
  if (frame.placedCombatEnvironIds.length > 0) {
    const board = requireBoard(state);
    const { frameId: combatSeqId, allocators } = allocateFrameId(board, "reb_combat_seq");
    const combatSeqFrame: RebellionCombatSequenceFrame = {
      kind: "rebellion_combat_sequence",
      frameId: combatSeqId,
      planetId: frame.planetId,
      eligibleCombatEnvironIds: frame.placedCombatEnvironIds,
      completedEnvironIds: [],
    };
    return {
      state: { ...state, board: { ...board, allocators } },
      step: { kind: "push", parent: frame, child: combatSeqFrame },
    };
  }

  return {
    state,
    step: {
      kind: "complete",
      result: {
        frameId: frame.frameId,
        kind: "rebellion_spawn",
        status: "completed",
        payload: {
          planetId: frame.planetId,
          withheldUnitIds: frame.withheldUnitIds,
          placedCombatEnvironIds: [],
        },
      },
    },
  };
}
