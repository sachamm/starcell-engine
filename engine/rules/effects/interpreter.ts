import { createDominoTrigger, enqueueDominoTrigger } from "../province/domino.js";
import { resolveVariants } from "../variants/resolver.js";
import { resolveEffectiveUnitTemplate } from "../../core/unit-resolve.js";
import { creditProvinceForcePoints, debitProvinceForcePoints, getAuthoritativeForcePoints } from "../province/economy.js";
import { byCreation, dispatchProvinceAbort, pruneDanglingRevealGrants, eligibleSubstitutes, selectSubversionSpawnTemplate } from "./helpers.js";
import type { Effect, StatKey } from "../../core/campaign.js";
import { compareOrdinal } from "../../core/canonical.js";
import type { DomainEvent } from "../../core/events.js";
import type { RebellionSpawnFrame, ResolutionFrame } from "../../core/frames.js";
import type {
  ActualController,
  EntityId,
  EnvironId,
  OperativeId,
  PdbLevel,
  PlanetId,
  PossessionId,
  TransportId,
  UnitId,
} from "../../core/ids.js";
import { nextIntRouted, rollDieRouted } from "../../core/rng-adapter.js";
import type { ActiveStatModifier, GameState, OperativeState, UnitState } from "../../core/state.js";
import { canOperativeHoldPossession } from "../possessions/disposal.js";
import { returnToProvincePool, withEconomy } from "../province/economy.js";
import type { ProvinceBoard } from "../province/types.js";
import { computeEnvironStackingUsage } from "../queries/stacking.js";
import { isLoyaltyLocked, oppositeRole, shiftLoyaltyValue } from "../queries/tables.js";
import { evaluateCondition } from "./conditions.js";
import {
  addRevealGrant,
  allocateCreationOrdinal,
  allocateId,
  appendDomainEvent,
  applyEnvironDetectionContagion,
  checkRebellionStoppedNote3,
  clearDanglingPrisonerGuards,
  enforceCampRemovalForPlanet,
  findCharacterDef,
  findEnvironDef,
  findPlanetIdForEnviron,
  findTransportDef,
  findUnitTemplateDef,
  getActualController,
  getBaseStat,
  getEffectiveEndurance,
  getOperativesInEnviron,
  getUnitsInEnviron,
  isOperativeDetectedForTargeting,
  pruneMissionGroupsToActiveMembers,
  requireBoard,
  resolveChooserRole,
} from "./helpers.js";
import type { EffectEvalContext, EffectChoices, EffectExecutionResult, EffectSideEffect } from "./types.js";

interface MutableChoiceBox {
  current: EffectChoices | undefined;
}

function requireCompleteSelection(
  ids: readonly string[],
  candidates: readonly string[],
  count: number,
): void {
  const eligible = new Set(candidates);
  if (ids.length !== Math.min(count, eligible.size) || new Set(ids).size !== ids.length ||
      Array.from(ids).some((id) => !eligible.has(id))) {
    throw new RangeError("Expected a complete selection of distinct eligible targets.");
  }
}

function cloneEffectChoices(choices: EffectChoices | undefined): EffectChoices | undefined {
  if (choices === undefined) {
    return undefined;
  }
  return {
    ...(choices.chosenOptionId !== undefined ? { chosenOptionId: choices.chosenOptionId } : {}),
    ...(choices.chosenUnitIds !== undefined ? { chosenUnitIds: [...choices.chosenUnitIds] } : {}),
    ...(choices.chosenOperativeIds !== undefined
      ? { chosenOperativeIds: [...choices.chosenOperativeIds] }
      : {}),
    ...(choices.chosenPossessionIds !== undefined
      ? { chosenPossessionIds: [...choices.chosenPossessionIds] }
      : {}),
    ...(choices.chosenStat !== undefined ? { chosenStat: choices.chosenStat } : {}),
    ...(choices.chosenTransportId !== undefined
      ? { chosenTransportId: choices.chosenTransportId }
      : {}),
    ...(choices.chosenTargetOperativeId !== undefined
      ? { chosenTargetOperativeId: choices.chosenTargetOperativeId }
      : {}),
    ...(choices.chosenSubvertOptionIndex !== undefined
      ? { chosenSubvertOptionIndex: choices.chosenSubvertOptionIndex }
      : {}),
  };
}

function consumeChoiceKeys(box: MutableChoiceBox, keys: readonly (keyof EffectChoices)[]): void {
  if (box.current === undefined) {
    return;
  }
  const next: Record<string, unknown> = { ...box.current };
  for (const key of keys) {
    delete next[key];
  }
  box.current = Object.keys(next).length > 0 ? (next as EffectChoices) : undefined;
}

function withBoxChoices(ctx: EffectEvalContext, box: MutableChoiceBox): EffectEvalContext {
  const { choices: _prev, ...rest } = ctx;
  return box.current !== undefined ? { ...rest, choices: box.current } : rest;
}

function disposeOperativePossessions(
  state: GameState,
  operativeId: OperativeId,
  cause: "killed" | "captured",
  captorRole?: "insurgent" | "hegemony",
): GameState {
  const board = requireBoard(state);
  const op = board.operatives[operativeId];
  if (op === undefined) return state;

  const nextPossessions = { ...board.possessions };
  for (const pos of Object.values(board.possessions)) {
    if (pos.ownerOperativeId === operativeId && pos.zone === "owned") {
      if (cause === "killed") {
        nextPossessions[pos.id] = {
          ...pos,
          zone: "removed",
          ownerOperativeId: null,
          declaredInContext: null,
        };
      } else {
        nextPossessions[pos.id] = {
          ...pos,
          zone: "confiscated",
          ownerOperativeId: null,
          confiscatedByRole: captorRole ?? oppositeRole(op.role),
          declaredInContext: null,
        };
      }
    }
  }

  // Handle transport reassignment or disposal (Appendix B.1 Paths #3, #4, #5)
  const nextTransports = { ...board.transports };
  const nextOps = { ...board.operatives };
  if (op.transportId !== null) {
    const tr = nextTransports[op.transportId];
    if (tr !== undefined) {
      // Check if exclusive pilot transport (Path #5)
      const trDef = findTransportDef(
        // We don't have campaign here, check by owner reassignment fallback
        { possessions: { transports: [], possessions: [] } } as never,
        tr.id,
      );
      void trDef;
      // Try to reassign to a co-located friendly operative without a transport
      const coLocatedOp =
        op.environId !== null
          ? getOperativesInEnviron(board, op.environId, op.role).find(
              (o) =>
                o.id !== operativeId &&
                (o.lane === "military_stack" || o.lane === "mission_stack") &&
                o.transportId === null,
            )
          : undefined;

      if (coLocatedOp !== undefined) {
        nextTransports[tr.id] = { ...tr, ownerOperativeId: coLocatedOp.id };
        nextOps[coLocatedOp.id] = { ...coLocatedOp, transportId: tr.id };
      } else if (
        op.environId !== null &&
        getUnitsInEnviron(board, op.environId, op.role).length > 0
      ) {
        // Stays with friendly military in Environ
        nextTransports[tr.id] = { ...tr, ownerOperativeId: null };
      } else {
        // Unstacked transport returns to Possession Deck
        nextTransports[tr.id] = {
          ...tr,
          zone: "deck",
          environId: null,
          ownerOperativeId: null,
          damaged: false,
        };
      }
    }
  }

  return {
    ...state,
    board: {
      ...board,
      possessions: nextPossessions,
      transports: nextTransports,
      operatives: nextOps,
    },
  };
}

function killOperativeById(
  state: GameState,
  operativeId: OperativeId,
  ctx: EffectEvalContext,
): { readonly state: GameState; readonly events: readonly DomainEvent[] } {
  const board = requireBoard(state);
  const op = board.operatives[operativeId];
  if (op === undefined || op.lane === "eliminated") {
    return { state, events: [] };
  }

  // Check exclusive transport rule (Path #5)
  let nextState = state;
  if (op.transportId !== null) {
    const trDef = findTransportDef(ctx.ruleContext.campaign, op.transportId);
    if (trDef?.exclusivePilotId === operativeId) {
      const tr = board.transports[op.transportId];
      if (tr !== undefined) {
        nextState = {
          ...nextState,
          board: {
            ...requireBoard(nextState),
            transports: {
              ...requireBoard(nextState).transports,
              [tr.id]: {
                ...tr,
                zone: "removed",
                environId: null,
                ownerOperativeId: null,
              },
            },
            operatives: {
              ...requireBoard(nextState).operatives,
              [operativeId]: { ...op, transportId: null },
            },
          },
        };
      }
    }
  }

  nextState = disposeOperativePossessions(nextState, operativeId, "killed");
  const nextBoard = requireBoard(nextState);
  const latestOp = nextBoard.operatives[operativeId]!;
  nextState = clearDanglingPrisonerGuards(
    pruneMissionGroupsToActiveMembers({
      ...nextState,
      board: {
        ...nextBoard,
        operatives: {
          ...nextBoard.operatives,
          [operativeId]: {
            ...latestOp,
            lane: "eliminated",
            environId: null,
            detected: false,
            transportId: null,
            guardedById: null,
          },
        },
      },
    }, ctx.ruleContext),
  );

  if (board.province && op.isSubstitute) {
    const b = requireBoard(nextState);
    const operatives = { ...b.operatives };
    delete operatives[operativeId];
    const counts = b.retiredSubstituteCountByRole ?? { insurgent: 0, hegemony: 0 };
    const known = nextState.lastKnownByRole;
    nextState = { ...nextState, board: { ...b, operatives,
      retiredSubstituteCountByRole: { ...counts, [op.role]: counts[op.role] + 1 } },
      ...(nextState.revealGrants && { revealGrants: nextState.revealGrants.filter(g => g.targetEntityId !== operativeId) }),
      ...(known && { lastKnownByRole: {
        insurgent: known.insurgent.filter(k => k.entityId !== operativeId),
        hegemony: known.hegemony.filter(k => k.entityId !== operativeId),
      } }) };
  }
  const ev = appendDomainEvent(nextState, "operative.killed", ctx.actorRole, "public", {
    operativeId,
    role: op.role,
    environId: op.environId,
  });
  return { state: ev.state, events: [ev.event] };
}

function captureOperativeById(
  state: GameState,
  operativeId: OperativeId,
  captorRole: "insurgent" | "hegemony",
  ctx: EffectEvalContext,
): { readonly state: GameState; readonly events: readonly DomainEvent[] } {
  const board = requireBoard(state);
  const op = board.operatives[operativeId];
  if (op === undefined || op.lane === "eliminated" || op.lane === "prisoner") {
    return { state, events: [] };
  }

  let nextState = state;
  if (op.transportId !== null) {
    const trDef = findTransportDef(ctx.ruleContext.campaign, op.transportId);
    if (trDef?.exclusivePilotId === operativeId) {
      const tr = board.transports[op.transportId];
      if (tr !== undefined) {
        nextState = {
          ...nextState,
          board: {
            ...requireBoard(nextState),
            transports: {
              ...requireBoard(nextState).transports,
              [tr.id]: {
                ...tr,
                zone: "removed",
                environId: null,
                ownerOperativeId: null,
              },
            },
            operatives: {
              ...requireBoard(nextState).operatives,
              [operativeId]: { ...op, transportId: null },
            },
          },
        };
      }
    }
  }

  nextState = disposeOperativePossessions(nextState, operativeId, "captured", captorRole);
  const nextBoard = requireBoard(nextState);
  const latestOp = nextBoard.operatives[operativeId]!;

  // Pick a guard in the same environ if present
  const guard =
    latestOp.environId !== null
      ? (getOperativesInEnviron(nextBoard, latestOp.environId, captorRole).find(
          (o) => o.lane === "military_stack" || o.lane === "mission_stack",
        )?.id ??
        getUnitsInEnviron(nextBoard, latestOp.environId, captorRole)[0]?.id ??
        null)
      : null;

  nextState = clearDanglingPrisonerGuards(
    pruneMissionGroupsToActiveMembers({
      ...nextState,
      board: {
        ...nextBoard,
        operatives: {
          ...nextBoard.operatives,
          [operativeId]: {
            ...latestOp,
            lane: "prisoner",
            detected: false,
            transportId: null,
            guardedById: guard,
          },
        },
      },
    }, ctx.ruleContext),
  );

  const ev = appendDomainEvent(nextState, "operative.captured", captorRole, "public", {
    operativeId,
    role: op.role,
    captorRole,
    environId: latestOp.environId,
  });
  return { state: ev.state, events: [ev.event] };
}

function enqueueLoyaltyDomino(state: GameState, ctx: EffectEvalContext, planetId: PlanetId, delta: number): GameState {
  if (!state.board?.province || Math.abs(delta) < 2 || (ctx.missionCode !== "D" && ctx.missionCode !== "C")) return state;
  const alloc = allocateId(state, "frame", "domino");
  const board = requireBoard(alloc.state) as ProvinceBoard;
  const trigger = createDominoTrigger(board, ctx.ruleContext, alloc.id, 1, ctx.actorRole, planetId);
  return { ...alloc.state, board: enqueueDominoTrigger(board, ctx.ruleContext, trigger) };
}

function executeSingleEffect(
  effect: Effect,
  state: GameState,
  ctx: EffectEvalContext,
  choiceBox: MutableChoiceBox,
): EffectExecutionResult {
  const board = requireBoard(state);
  const { campaign } = ctx.ruleContext;
  const enemyRole = oppositeRole(ctx.actorRole);
  const compareTargets = board.province ? (a: string, b: string) =>
    byCreation(board.operatives[a] ?? board.units[a] ?? {}, board.operatives[b] ?? board.units[b] ?? {}) : compareOrdinal;
  const planetId: PlanetId | undefined =
    ctx.planetId ?? (ctx.environId !== undefined ? findPlanetIdForEnviron(board, ctx.environId) : undefined);

  switch (effect.kind) {
    case "conditional": {
      const cond = evaluateCondition(effect.when, state, ctx);
      const branch = cond ? effect.then : (effect.else ?? []);
      return executeEffectsInternal(branch, state, ctx, choiceBox);
    }

    case "choose_one": {
      const feasible = effect.options.filter(
        (opt) => opt.feasibleWhen === undefined || evaluateCondition(opt.feasibleWhen, state, ctx),
      );
      if (feasible.length === 0) {
        // onNoneFeasible: "skip"
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }
      if (
        ctx.deferPlayerChoices === true &&
        ctx.choices?.chosenOptionId === undefined &&
        effect.chooser !== "random" &&
        feasible.length >= 2
      ) {
        const chooserRole = resolveChooserRole(effect.chooser, ctx.actorRole);
        return {
          state,
          sideEffects: [
            {
              kind: "choose_option_prompt",
              chooserRole,
              options: feasible.map((o) => o.id),
            },
          ],
          pendingFrames: [],
          events: [],
        };
      }
      let selected =
        ctx.choices?.chosenOptionId !== undefined
          ? feasible.find((o) => o.id === ctx.choices!.chosenOptionId)
          : undefined;
      if (ctx.choices?.chosenOptionId !== undefined) {
        consumeChoiceKeys(choiceBox, ["chosenOptionId"]);
      }
      let nextState = state;
      if (selected === undefined) {
        if (effect.chooser === "random" && feasible.length > 1) {
          const draw = nextIntRouted(state.rng, 0, feasible.length - 1, { legacyStream: "dice", v3Domain: "combat" });
          nextState = { ...state, rng: draw.next };
          selected = feasible[draw.value]!;
        } else {
          selected = feasible[0]!;
        }
      }
      return executeEffectsInternal(selected.effects, nextState, withBoxChoices(ctx, choiceBox), choiceBox);
    }

    case "roll_table": {
      const roll = rollDieRouted(state.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
      let nextState: GameState = { ...state, rng: roll.next };
      const ev = appendDomainEvent(nextState, "effect.roll_table", ctx.actorRole, "public", {
        die: roll.value,
        environId: ctx.environId ?? null,
      });
      nextState = ev.state;
      const row = effect.rows.find((r) => roll.value >= r.from && roll.value <= r.to);
      if (row === undefined) {
        return { state: nextState, sideEffects: [], pendingFrames: [], events: [ev.event] };
      }
      const sub = executeEffectsInternal(row.effects, nextState, ctx, choiceBox);
      return {
        state: sub.state,
        sideEffects: sub.sideEffects,
        pendingFrames: sub.pendingFrames,
        events: [ev.event, ...sub.events],
        ...(sub.remainingEffects !== undefined ? { remainingEffects: sub.remainingEffects } : {}),
        ...(ctx.boundBaseController !== undefined
          ? { boundBaseController: ctx.boundBaseController }
          : {}),
      };
    }

    case "shift_loyalty": {
      if (planetId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const planet = board.planets[planetId];
      if (planet === undefined || isLoyaltyLocked(planet.controlState)) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }
      const nextLoyalty = shiftLoyaltyValue(
        planet.loyalty,
        effect.delta,
        effect.direction,
        ctx.actorRole,
      );
      let nextState: GameState = {
        ...state,
        board: {
          ...board,
          planets: {
            ...board.planets,
            [planetId]: {
              ...planet,
              loyalty: nextLoyalty,
              coupMarker: effect.placeCoupMarker ? true : planet.coupMarker,
            },
          },
        },
      };
      nextState = enforceCampRemovalForPlanet(nextState, planetId);
      nextState = enqueueLoyaltyDomino(nextState, ctx, planetId, nextLoyalty - planet.loyalty);
      const ev = appendDomainEvent(nextState, "planet.loyalty_shifted", ctx.actorRole, "public", {
        planetId,
        from: planet.loyalty,
        to: nextLoyalty,
        coupMarker: effect.placeCoupMarker ?? false,
      });
      return { state: ev.state, sideEffects: [], pendingFrames: [], events: [ev.event] };
    }

    case "set_loyalty": {
      if (planetId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const planet = board.planets[planetId];
      if (planet === undefined || isLoyaltyLocked(planet.controlState)) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }
      let nextState: GameState = {
        ...state,
        board: {
          ...board,
          planets: {
            ...board.planets,
            [planetId]: {
              ...planet,
              loyalty: effect.level,
            },
          },
        },
      };
      nextState = enforceCampRemovalForPlanet(nextState, planetId);
      nextState = enqueueLoyaltyDomino(nextState, ctx, planetId, effect.level - planet.loyalty);
      const ev = appendDomainEvent(nextState, "planet.loyalty_set", ctx.actorRole, "public", {
        planetId,
        from: planet.loyalty,
        to: effect.level,
      });
      return { state: ev.state, sideEffects: [], pendingFrames: [], events: [ev.event] };
    }

    case "start_rebellion": {
      if (planetId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const planet = board.planets[planetId];
      if (
        planet === undefined ||
        (planet.controlState !== "hegemony_controlled" &&
          planet.controlState !== "rebellion_stopped")
      ) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }

      // R2-P1-3: Let RebellionSpawnFrame own BOTH the controlState transition (so it computes
      // accurate rebellion_stopped vs hegemony_controlled + popular_surge FP yields before flipping)
      // and scenario reinforcement queueing (single queue, single rebellion.started event).
      const frameAlloc = allocateId(state, "frame", "rebellion_spawn");
      const nextState = frameAlloc.state;
      const spawnFrame: RebellionSpawnFrame = {
        kind: "rebellion_spawn",
        frameId: frameAlloc.id,
        planetId,
        remainingPlacementEnvironIds: board.province ? [...planet.environIds] : [...planet.environIds].sort(compareOrdinal),
        withheldUnitIds: [],
        placedCombatEnvironIds: [],
      };
      return {
        state: nextState,
        sideEffects: [{ kind: "rebellion_started", planetId }],
        pendingFrames: [spawnFrame],
        events: [],
      };
    }

    case "stop_rebellion": {
      if (planetId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const planet = board.planets[planetId];
      if (
        planet === undefined ||
        (planet.controlState !== "rebellion" && planet.controlState !== "insurgent_controlled")
      ) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }
      let nextState: GameState = {
        ...state,
        board: {
          ...board,
          planets: {
            ...board.planets,
            [planetId]: {
              ...planet,
              controlState: "rebellion_stopped",
              loyalty: -2,
            },
          },
        },
      };
      // Immediately check Control Matrix Note 3!
      nextState = checkRebellionStoppedNote3(nextState, planetId);
      const ev = appendDomainEvent(nextState, "planet.rebellion_stopped", ctx.actorRole, "public", {
        planetId,
        controlState: requireBoard(nextState).planets[planetId]!.controlState,
      });
      return { state: ev.state, sideEffects: [], pendingFrames: [], events: [ev.event] };
    }

    case "set_pdb_status": {
      if (planetId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const planet = board.planets[planetId];
      if (planet === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const controller = ctx.boundBaseController ?? getActualController(board, planetId);
      const expectedRole = effect.owner === "actor" ? ctx.actorRole : enemyRole;
      if (controller !== expectedRole) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }
      const nextState: GameState = {
        ...state,
        board: {
          ...board,
          planets: {
            ...board.planets,
            [planetId]: {
              ...planet,
              pdbStatus: effect.status,
            },
          },
        },
      };
      const ev = appendDomainEvent(nextState, "planet.pdb_status_changed", ctx.actorRole, "public", {
        planetId,
        status: effect.status,
      });
      return { state: ev.state, sideEffects: [], pendingFrames: [], events: [ev.event] };
    }

    case "modify_pdb_level": {
      if (planetId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const planet = board.planets[planetId];
      if (planet === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const controller = ctx.boundBaseController ?? getActualController(board, planetId);
      const expectedRole = effect.owner === "actor" ? ctx.actorRole : enemyRole;
      if (controller !== expectedRole) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }
      if (effect.effectiveOnly === true) {
        return {
          state,
          sideEffects: [{ kind: "effective_pdb_delta", planetId, delta: effect.delta }],
          pendingFrames: [],
          events: [],
        };
      }
      const nextLevel = Math.max(0, Math.min(2, planet.pdbLevel + effect.delta)) as PdbLevel;
      const nextState: GameState = {
        ...state,
        board: {
          ...board,
          planets: {
            ...board.planets,
            [planetId]: {
              ...planet,
              pdbLevel: nextLevel,
            },
          },
        },
      };
      const ev = appendDomainEvent(nextState, "planet.pdb_level_changed", ctx.actorRole, "public", {
        planetId,
        from: planet.pdbLevel,
        to: nextLevel,
      });
      return { state: ev.state, sideEffects: [], pendingFrames: [], events: [ev.event] };
    }

    case "establish_camp": {
      if (ctx.environId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const env = board.environs[ctx.environId];
      if (env === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const nextState: GameState = {
        ...state,
        board: {
          ...board,
          environs: {
            ...board.environs,
            [ctx.environId]: {
              ...env,
              hasInsurgentCamp: true,
              campUsableTurn: state.turn + 1,
            },
          },
        },
      };
      const ev = appendDomainEvent(nextState, "environ.camp_established", ctx.actorRole, "public", {
        environId: ctx.environId,
        usableTurn: state.turn + 1,
      });
      return { state: ev.state, sideEffects: [], pendingFrames: [], events: [ev.event] };
    }

    case "eliminate_enemy_units": {
      const targetEnvIds: readonly EnvironId[] =
        effect.targetScope === "environ"
          ? ctx.environId !== undefined
            ? [ctx.environId]
            : []
          : planetId !== undefined && board.planets[planetId] !== undefined
            ? board.planets[planetId]!.environIds
            : [];

      const candidates: UnitState[] = [];
      for (const envId of targetEnvIds) {
        for (const u of getUnitsInEnviron(board, envId, enemyRole)) {
          if (effect.staticMilitiaOnly === true) {
            const tmpl = findUnitTemplateDef(campaign, u.templateId, ctx.ruleContext.ruleset.config.tier);
            if (tmpl === undefined || tmpl.mobile || tmpl.environCombat !== 1) {
              continue;
            }
          }
          candidates.push(u);
        }
      }
      if (candidates.length === 0) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }

      if (
        ctx.deferPlayerChoices === true &&
        ctx.choices?.chosenUnitIds === undefined &&
        effect.chooser !== "random" &&
        candidates.length > effect.maxUnits
      ) {
        const chooserRole = resolveChooserRole(effect.chooser, ctx.actorRole);
        let nextState = state;
        let revealScopeId: EntityId | undefined;
        // R-P1-2: Issue temporary reveal grants for concealed enemy units before emitting missions.chooseTarget
        const hasConcealedTarget = candidates.some((u) => {
          if (u.role === chooserRole || u.revealed) return false;
          const tmpl = findUnitTemplateDef(campaign, u.templateId, ctx.ruleContext.ruleset.config.tier);
          return tmpl === undefined || tmpl.hiddenStrength === true;
        });
        if (hasConcealedTarget) {
          const scopeAlloc = allocateId(nextState, "entity", "reveal_target");
          revealScopeId = scopeAlloc.id;
          nextState = scopeAlloc.state;
          // Reveal ONLY the eligible candidate units, never unrelated enemy units in the environ.
          for (const u of candidates) {
            if (u.role !== chooserRole) {
              nextState = addRevealGrant(nextState, u.id, chooserRole, {
                kind: "end_of_combat",
                combatId: revealScopeId,
              }).state;
            }
          }
          // Province target choices disclose through the scoped grants alone.
          if (board.province) nextState = { ...nextState, board: { ...requireBoard(nextState), units: board.units } };
        }
        return {
          state: nextState,
          sideEffects: [
            {
              kind: "choose_target_prompt",
              chooserRole,
              targetKind: "unit",
              requiredCount: effect.maxUnits,
              eligibleTargetIds: candidates.map((c) => c.id).sort(compareTargets),
              ...(revealScopeId !== undefined ? { revealScopeId } : {}),
            },
          ],
          pendingFrames: [],
          events: [],
        };
      }

      const selectedIds: UnitId[] = [];
      let nextState = state;
      if (ctx.choices?.chosenUnitIds !== undefined) {
        requireCompleteSelection(ctx.choices.chosenUnitIds, candidates.map((c) => c.id), effect.maxUnits);
        selectedIds.push(...ctx.choices.chosenUnitIds);
        consumeChoiceKeys(choiceBox, ["chosenUnitIds", "chosenOperativeIds", "chosenSubvertOptionIndex"]);
      } else if (effect.chooser === "random") {
        const pool = [...candidates];
        while (selectedIds.length < effect.maxUnits && pool.length > 0) {
          const draw = nextIntRouted(nextState.rng, 0, pool.length - 1, { legacyStream: "dice", v3Domain: "combat" });
          nextState = { ...nextState, rng: draw.next };
          const [picked] = pool.splice(draw.value, 1);
          if (picked !== undefined) selectedIds.push(picked.id);
        }
      } else {
        for (const c of candidates) {
          if (selectedIds.length < effect.maxUnits) {
            selectedIds.push(c.id);
          }
        }
      }

      const currentBoard = requireBoard(nextState);
      const events: DomainEvent[] = [];
      if (currentBoard.province !== undefined) {
        let nextProvinceBoard = currentBoard as ProvinceBoard;
        for (const id of selectedIds) {
          nextProvinceBoard = returnToProvincePool(nextProvinceBoard, id, campaign);
        }
        nextState = clearDanglingPrisonerGuards(pruneDanglingRevealGrants({
          ...nextState,
          board: nextProvinceBoard,
        }));
      } else {
        const nextUnits = { ...currentBoard.units };
        for (const id of selectedIds) {
          const u = nextUnits[id];
          if (u === undefined) continue;
          // RUL-19: Eliminated concealed units are revealed in the elimination event
          nextUnits[id] = {
            ...u,
            status: "eliminated",
            environId: null,
            revealed: true,
          };
        }
        nextState = clearDanglingPrisonerGuards({
          ...nextState,
          board: {
            ...currentBoard,
            units: nextUnits,
          },
        });
      }
      for (const id of selectedIds) {
        const u = board.units[id]!;
        const ev = appendDomainEvent(nextState, "unit.eliminated", ctx.actorRole, "public", {
          unitId: id,
          templateId: u.templateId,
          role: u.role,
          environId: u.environId,
          revealed: true,
          revealedOnElimination: !u.revealed,
        });
        nextState = ev.state;
        events.push(ev.event);
      }
      if (planetId !== undefined) {
        nextState = checkRebellionStoppedNote3(nextState, planetId);
      }
      return { state: nextState, sideEffects: [], pendingFrames: [], events };
    }

    case "subvert_enemy_units": {
      if (ctx.environId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const envDef = findEnvironDef(campaign, ctx.environId);
      if (envDef === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };

      const enemyUnits = getUnitsInEnviron(board, ctx.environId, enemyRole);
      const feasibleOptions: {
        readonly index: number;
        readonly matchingUnits: readonly UnitState[];
        readonly count: number;
      }[] = [];

      effect.removeOptions.forEach((opt, idx) => {
        const matching = enemyUnits.filter((u) => {
          const tmpl = findUnitTemplateDef(campaign, u.templateId, ctx.ruleContext.ruleset.config.tier);
          if (!tmpl || tmpl.category !== opt.unitCategory) return false;
          const cls = tmpl.unitClass;
          return !board.province || (cls !== "elite" && cls !== "specialist_ambush" && cls !== "space");
        });
        if (matching.length >= opt.count) {
          feasibleOptions.push({ index: idx, matchingUnits: matching, count: opt.count });
        }
      });

      if (feasibleOptions.length === 0) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }

      // R-P2-7: Emit choose_target_prompt when >1 candidate choice exists for subvert_enemy_units
      const allCandidateUnitIds = [
        ...new Set(feasibleOptions.flatMap((o) => o.matchingUnits.map((u) => u.id))),
      ].sort(compareTargets);
      const hasMultipleSubvertChoices =
        feasibleOptions.length > 1 ||
        feasibleOptions[0]!.matchingUnits.length > feasibleOptions[0]!.count;
      if (
        ctx.deferPlayerChoices === true &&
        (ctx.choices?.chosenUnitIds === undefined || ctx.choices.chosenUnitIds.length === 0) &&
        hasMultipleSubvertChoices &&
        allCandidateUnitIds.length > 1
      ) {
        const chooserRole = resolveChooserRole(effect.chooser, ctx.actorRole);
        let nextState = state;
        let revealScopeId: EntityId | undefined;
        const hasConcealed = feasibleOptions.some((o) =>
          o.matchingUnits.some((u) => {
            if (u.role === chooserRole || u.revealed) return false;
            const tmpl = findUnitTemplateDef(campaign, u.templateId, ctx.ruleContext.ruleset.config.tier);
            return tmpl === undefined || tmpl.hiddenStrength === true;
          }),
        );
        if (hasConcealed) {
          const scopeAlloc = allocateId(nextState, "entity", "reveal_subvert");
          revealScopeId = scopeAlloc.id;
          nextState = scopeAlloc.state;
          // Reveal ONLY the eligible subversion candidates, never unrelated enemy units.
          const candIdSet = new Set(allCandidateUnitIds);
          for (const u of enemyUnits) {
            if (u.role !== chooserRole && candIdSet.has(u.id)) {
              nextState = addRevealGrant(nextState, u.id, chooserRole, {
                kind: "end_of_combat",
                combatId: revealScopeId,
              }).state;
            }
          }
          // Province target choices disclose through the scoped grants alone.
          if (board.province) nextState = { ...nextState, board: { ...requireBoard(nextState), units: board.units } };
        }
        return {
          state: nextState,
          sideEffects: [
            {
              kind: "choose_target_prompt",
              chooserRole,
              targetKind: "unit",
              eligibleTargetIds: allCandidateUnitIds,
              subvertOptions: feasibleOptions.map(({ count, matchingUnits }) => ({
                count,
                unitIds: matchingUnits.map((u) => u.id).sort(compareTargets),
              })),
              ...(revealScopeId !== undefined ? { revealScopeId } : {}),
            },
          ],
          pendingFrames: [],
          events: [],
        };
      }

      const ids = ctx.choices?.chosenUnitIds;
      const index = ctx.choices?.chosenSubvertOptionIndex;
      const selected = ids === undefined ? undefined : new Set(ids);
      const option = feasibleOptions.find((o) =>
        (index === undefined || o.index === index) &&
        (selected === undefined ||
          (ids!.length === o.count && selected.size === o.count &&
            o.matchingUnits.filter((u) => selected.has(u.id)).length === o.count)),
      );
      if (option === undefined) {
        throw new RangeError("Subversion requires a complete selection from one removal option.");
      }
      const chosenUnits = selected === undefined
        ? option.matchingUnits.slice(0, option.count)
        : option.matchingUnits.filter((u) => selected.has(u.id));
      if (index !== undefined || ids !== undefined) {
        consumeChoiceKeys(choiceBox, ["chosenUnitIds", "chosenOperativeIds", "chosenSubvertOptionIndex"]);
      }

      let nextState = state;
      const events: DomainEvent[] = [];

      // Find a matching insurgent unit template for spawn
      const effective = board.province ? campaign.units.map(t => {
        const unit = resolveEffectiveUnitTemplate(t, "province");
        // Earlier province catalogs used ground for a local garrison.
        return unit.category === "insurgent_garrison" && unit.unitClass === "ground"
          ? { ...unit, unitClass: "garrison" as const } : unit;
      }) : [];
      const pool = (board as ProvinceBoard).province?.economy.poolRemainingByTemplate ?? {};
      const spawnTemplate = board.province ? (
        selectSubversionSpawnTemplate(effective, ctx.actorRole, effect.spawnUnitCategory, envDef.environType, pool) ??
        selectSubversionSpawnTemplate(effective, ctx.actorRole, effect.spawnUnitCategory, envDef.environType,
          Object.fromEntries(effective.map(t => [t.id, 1])))
      ) : campaign.units.find(
        (t) =>
          t.role === ctx.actorRole &&
          t.category === effect.spawnUnitCategory &&
          (!effect.matchEnvironType || t.environAffinity === undefined || t.environAffinity === envDef.environType),
      );

      let spawnedUnitId: UnitId | null = null;
      let spawnedStatus: "on_map" | "withheld" = "on_map";

      if (board.province !== undefined) {
        const creationOrdinal = allocateCreationOrdinal(board);
        let provinceBoard = board as ProvinceBoard;
        for (const u of chosenUnits) {
          provinceBoard = returnToProvincePool(provinceBoard, u.id, campaign);
        }
        nextState = pruneDanglingRevealGrants({ ...nextState, board: provinceBoard });

        if (spawnTemplate !== undefined) {
          const economy = provinceBoard.province.economy;
          const availablePool =
            economy.poolRemainingByTemplate[spawnTemplate.id] ??
            economy.unitPoolRemaining?.[spawnTemplate.id] ??
            0;
          if (availablePool <= 0) {
            spawnedStatus = "withheld";
            const withheldEv = appendDomainEvent(
              nextState,
              "economy.subversionReplacementWithheld",
              ctx.actorRole,
              "public",
              {
                environId: ctx.environId,
                unitTemplateId: spawnTemplate.id,
                reason: "pool_exhausted",
              },
            );
            nextState = withheldEv.state;
            events.push(withheldEv.event);
          } else {
            const stackingUnits = Object.values(provinceBoard.units).map((u) => {
              const unitClass = findUnitTemplateDef(campaign, u.templateId, ctx.ruleContext.ruleset.config.tier)?.unitClass;
              return unitClass !== undefined ? { ...u, unitClass } : u;
            });
            const currentFriendlyUsage = computeEnvironStackingUsage(
              stackingUnits,
              ctx.environId,
              ctx.actorRole,
            );
            // onOverStack: "withhold"
            spawnedStatus = currentFriendlyUsage >= envDef.size ? "withheld" : "on_map";

            const alloc = allocateId(nextState, "entity", "u_subvert");
            nextState = alloc.state;
            spawnedUnitId = alloc.id;
            const allocBoard = requireBoard(nextState) as ProvinceBoard;
            const nextUnits = {
              ...allocBoard.units,
              [alloc.id]: {
                id: alloc.id,
                templateId: spawnTemplate.id,
                role: ctx.actorRole,
                environId: spawnedStatus === "on_map" ? ctx.environId : null,
                status: spawnedStatus,
                originEnvironId: ctx.environId,
                environAffinity: envDef.environType,
                creationOrdinal,
                movedThisSegment: false,
                reactedThisSegment: false,
                revealed: true,
              },
            };
            const updatedBoard = withEconomy(
              { ...allocBoard, units: nextUnits },
              {
                poolRemainingByTemplate: {
                  ...allocBoard.province.economy.poolRemainingByTemplate,
                  [spawnTemplate.id]: availablePool - 1,
                },
              },
            );
            nextState = { ...nextState, board: updatedBoard };
          }
        }

        nextState = clearDanglingPrisonerGuards(nextState);
      } else {
        const nextUnits = { ...board.units };

        for (const u of chosenUnits) {
          nextUnits[u.id] = { ...u, status: "eliminated", environId: null, revealed: true };
        }

        if (spawnTemplate !== undefined) {
          const currentFriendlyCount = getUnitsInEnviron(board, ctx.environId, ctx.actorRole).length;
          // onOverStack: "withhold"
          spawnedStatus = currentFriendlyCount >= envDef.size ? "withheld" : "on_map";

          // Reuse a pool unit if available, else allocate a new unit respecting pool limit
          const poolUnit = Object.values(nextUnits).find(
            (u) => u.status === "pool" && u.templateId === spawnTemplate.id && u.role === ctx.actorRole,
          );
          if (poolUnit !== undefined) {
            spawnedUnitId = poolUnit.id;
            nextUnits[poolUnit.id] = {
              ...poolUnit,
              status: spawnedStatus,
              environId: spawnedStatus === "on_map" ? ctx.environId : null,
              originEnvironId: ctx.environId,
              revealed: true,
            };
          } else {
            const alloc = allocateId(nextState, "entity", "u_subvert");
            nextState = alloc.state;
            spawnedUnitId = alloc.id;
            nextUnits[alloc.id] = {
              id: alloc.id,
              templateId: spawnTemplate.id,
              role: ctx.actorRole,
              environId: spawnedStatus === "on_map" ? ctx.environId : null,
              status: spawnedStatus,
              originEnvironId: ctx.environId,
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            };
          }
        }

        nextState = clearDanglingPrisonerGuards({
          ...nextState,
          board: {
            ...requireBoard(nextState),
            units: nextUnits,
          },
        });
      }

      const ev = appendDomainEvent(nextState, "units.subverted", ctx.actorRole, "public", {
        environId: ctx.environId,
        removedUnits: chosenUnits.map((u) => ({ unitId: u.id, templateId: u.templateId })),
        spawnedUnitId,
        spawnedStatus,
      });
      nextState = ev.state;
      events.push(ev.event);

      if (planetId !== undefined) {
        nextState = checkRebellionStoppedNote3(nextState, planetId);
      }

      return { state: nextState, sideEffects: [], pendingFrames: [], events };
    }

    case "reveal_enemy_military": {
      const targetEnvIds: readonly EnvironId[] =
        effect.scope === "environ"
          ? ctx.environId !== undefined
            ? [ctx.environId]
            : []
          : planetId !== undefined && board.planets[planetId] !== undefined
            ? board.planets[planetId]!.environIds
            : [];

      let nextState = state;
      const revealedUnitIds: UnitId[] = [];
      for (const envId of targetEnvIds) {
        for (const u of getUnitsInEnviron(requireBoard(nextState), envId, enemyRole)) {
          const granted = addRevealGrant(nextState, u.id, ctx.actorRole, {
            kind: "end_of_turn",
            turn: state.turn,
          });
          nextState = granted.state;
          revealedUnitIds.push(u.id);
        }
      }
      const ev = appendDomainEvent(nextState, "military.revealed", ctx.actorRole, "public", {
        scope: effect.scope,
        environId: ctx.environId ?? null,
        planetId: planetId ?? null,
        unitCount: revealedUnitIds.length,
      });
      return { state: ev.state, sideEffects: [], pendingFrames: [], events: [ev.event] };
    }

    case "record_popular_surge": {
      if (planetId === undefined || ctx.environId === undefined) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }
      const planet = board.planets[planetId];
      if (planet === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const nextState: GameState = {
        ...state,
        board: {
          ...board,
          planets: {
            ...board.planets,
            [planetId]: {
              ...planet,
              popularSurgeEnvironId: ctx.environId,
            },
          },
        },
      };
      const ev = appendDomainEvent(nextState, "planet.popular_surge", ctx.actorRole, "public", {
        planetId,
        environId: ctx.environId,
      });
      return { state: ev.state, sideEffects: [], pendingFrames: [], events: [ev.event] };
    }

    case "set_mission_phase_flag": {
      if (ctx.environId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const env = board.environs[ctx.environId];
      if (env === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const flags = env.missionPhaseFlags;
      let nextFlags = flags;
      switch (effect.flag) {
        case "block_enemy_search":
          nextFlags = { ...flags, blockEnemySearch: Boolean(effect.value) };
          break;
        case "block_creatures":
          nextFlags = { ...flags, blockCreatures: Boolean(effect.value) };
          break;
        case "block_bonus_draws":
          nextFlags = { ...flags, blockBonusDraws: Boolean(effect.value) };
          break;
        case "grant_extra_bonus_draw":
          nextFlags = {
            ...flags,
            extraBonusDraws: flags.extraBonusDraws + (typeof effect.value === "number" ? effect.value : 1),
          };
          break;
      }
      const nextState: GameState = {
        ...state,
        board: {
          ...board,
          environs: {
            ...board.environs,
            [ctx.environId]: {
              ...env,
              missionPhaseFlags: nextFlags,
            },
          },
        },
      };
      return { state: nextState, sideEffects: [], pendingFrames: [], events: [] };
    }

    case "modify_bonus_draws":
      return {
        state,
        sideEffects: [{ kind: "bonus_draws_delta", groupId: ctx.groupId ?? null, delta: effect.delta }],
        pendingFrames: [],
        events: [],
      };

    case "set_intel_objective": {
      const nextState: GameState = {
        ...state,
        board: {
          ...board,
          intelObjective: {
            ...board.intelObjective,
            [ctx.actorRole]: true,
          },
        },
      };
      const ev = appendDomainEvent(nextState, "faction.intel_objective_achieved", ctx.actorRole, "public", {
        role: ctx.actorRole,
      });
      return { state: ev.state, sideEffects: [], pendingFrames: [], events: [ev.event] };
    }

    case "recruit_operative": {
      if (ctx.environId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const reserves = Object.values(board.operatives)
        .filter((o) => o.role === ctx.actorRole && o.lane === "reserve")
        .sort((a, b) => board.province ? byCreation(a, b) : compareOrdinal(a.id, b.id));
      let nextState = state;
      const events: DomainEvent[] = [];
      const pool = [...reserves];
      for (let i = 0; i < effect.count; i++) {
        const substitutes = eligibleSubstitutes(nextState, ctx);
        const size = pool.length + substitutes.length;
        if (!size) break;
        const draw = nextIntRouted(nextState.rng, 0, size - 1, { legacyStream: "dice", v3Domain: "combat" });
        nextState = { ...nextState, rng: draw.next };
        const template = substitutes[draw.value - pool.length];
        let picked = pool[draw.value];
        if (template) {
          const alloc = allocateId(nextState, "entity", "sub_" + template.id);
          nextState = alloc.state;
          picked = { id: alloc.id, role: ctx.actorRole, characterDefId: template.id, isSubstitute: true,
            creationOrdinal: allocateCreationOrdinal(requireBoard(nextState)), lane: "reserve", environId: null,
            wounds: 0, detected: false, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false,
            guardedById: null, transportId: null, activeModifiers: [] };
        } else pool.splice(draw.value, 1);
        if (!picked) break;
        const curBoard = requireBoard(nextState);
        const charDef = template ?? findCharacterDef(campaign, picked.id);
        let grantedTransportId: TransportId | null = null;
        const nextTransports = { ...curBoard.transports };

        if (charDef?.signatureTransportId !== undefined) {
          const sigTr = nextTransports[charDef.signatureTransportId];
          if (sigTr !== undefined && sigTr.zone === "deck") {
            grantedTransportId = sigTr.id;
            nextTransports[sigTr.id] = {
              ...sigTr,
              zone: "on_map",
              environId: ctx.environId,
              ownerOperativeId: picked.id,
            };
          }
        }

        const existingMissionOps = getOperativesInEnviron(
          curBoard,
          ctx.environId,
          ctx.actorRole,
          "mission_stack",
        );
        const detected = existingMissionOps.some((o) => o.detected);

        nextState = {
          ...nextState,
          board: {
            ...curBoard,
            transports: nextTransports,
            operatives: {
              ...curBoard.operatives,
              [picked.id]: {
                ...picked,
                environId: ctx.environId,
                lane: "mission_stack",
                detected,
                transportId: grantedTransportId,
              },
            },
          },
        };
        const ev = appendDomainEvent(nextState, "operative.recruited", ctx.actorRole, "public", {
          operativeId: picked.id,
          environId: ctx.environId,
          signatureTransportId: grantedTransportId,
        });
        nextState = ev.state;
        events.push(ev.event);
      }

      return { state: nextState, sideEffects: [], pendingFrames: [], events };
    }

    case "acquire_possession": {
      const deckItems = Object.values(board.possessions)
        .filter((p) => p.zone === "deck")
        .sort((a, b) => compareOrdinal(a.id, b.id));
      if (deckItems.length === 0) return { state, sideEffects: [], pendingFrames: [], events: [] };

      const groupMembers: readonly OperativeId[] =
        ctx.groupId !== undefined && board.missionGroups[ctx.groupId] !== undefined
          ? board.missionGroups[ctx.groupId]!.memberIds.filter((id) => {
              const o = board.operatives[id];
              return o !== undefined && (o.lane === "mission_stack" || o.lane === "military_stack");
            })
          : ctx.actorOperativeId !== undefined
            ? [ctx.actorOperativeId]
            : [];

      const requestedRecipient = ctx.choices?.chosenOperativeIds?.[0];
      const fallbackRecipient = requestedRecipient ?? ctx.actorOperativeId ?? groupMembers[0];
      if (requestedRecipient !== undefined) {
        consumeChoiceKeys(choiceBox, ["chosenOperativeIds", "chosenUnitIds"]);
      }
      if (fallbackRecipient === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };

      let nextState = state;
      const events: DomainEvent[] = [];
      const sideEffects: EffectSideEffect[] = [];
      const pool = [...deckItems];

      for (let i = 0; i < effect.count && pool.length > 0; i += 1) {
        const draw = nextIntRouted(nextState.rng, 0, pool.length - 1, { legacyStream: "deck", v3Domain: "action_deck" });
        nextState = { ...nextState, rng: draw.next };
        const [picked] = pool.splice(draw.value, 1);
        if (picked === undefined) break;

        // R2-P3: Enforce holding limits (canOperativeHoldPossession)
        const eligibleHolders = (
          groupMembers.length > 0 ? groupMembers : [fallbackRecipient]
        ).filter((opId) => canOperativeHoldPossession(nextState, opId, picked.id, ctx.ruleContext));

        if (eligibleHolders.length === 0) {
          // No operative in group can hold this possession -> remains in deck
          continue;
        }

        // If deferPlayerChoices and multiple eligible recipients in group, let player choose via reward.assign
        if (
          ctx.deferPlayerChoices === true &&
          requestedRecipient === undefined &&
          eligibleHolders.length >= 2 &&
          effect.count === 1
        ) {
          sideEffects.push({
            kind: "reward_assign_prompt",
            chooserRole: ctx.actorRole,
            possessionId: picked.id,
            eligibleOperativeIds: [...eligibleHolders].sort(compareTargets),
          });
          // Explicit empty remainingEffects marks this leaf as already drawn so resumption
          // executes strictly the enclosing effect tail (never re-drawing this possession).
          return { state: nextState, sideEffects, pendingFrames: [], events, remainingEffects: [] };
        }

        const recipientId =
          requestedRecipient !== undefined && eligibleHolders.includes(requestedRecipient)
            ? requestedRecipient
            : eligibleHolders[0]!;

        const curBoard = requireBoard(nextState);
        nextState = {
          ...nextState,
          board: {
            ...curBoard,
            possessions: {
              ...curBoard.possessions,
              [picked.id]: {
                ...picked,
                zone: "owned",
                ownerOperativeId: recipientId,
              },
            },
          },
        };
        const ev = appendDomainEvent(nextState, "possession.acquired", ctx.actorRole, ctx.actorRole, {
          possessionId: picked.id,
          ownerOperativeId: recipientId,
        });
        nextState = ev.state;
        events.push(ev.event);
      }
      return { state: nextState, sideEffects, pendingFrames: [], events };
    }

    case "lose_possession": {
      const memberIds: readonly OperativeId[] =
        ctx.groupId !== undefined && board.missionGroups[ctx.groupId] !== undefined
          ? board.missionGroups[ctx.groupId]!.memberIds
          : ctx.actorOperativeId !== undefined
            ? [ctx.actorOperativeId]
            : [];
      const memberSet = new Set(memberIds);
      const owned = Object.values(board.possessions)
        .filter((p) => p.zone === "owned" && p.ownerOperativeId !== null && memberSet.has(p.ownerOperativeId))
        .sort((a, b) => compareOrdinal(a.id, b.id));
      if (owned.length === 0) return { state, sideEffects: [], pendingFrames: [], events: [] };

      let nextState = state;
      const chosenIds: PossessionId[] = [];
      if (ctx.choices?.chosenPossessionIds !== undefined && ctx.choices.chosenPossessionIds.length > 0) {
        const ownedSet = new Set(owned.map((p) => p.id));
        for (const id of ctx.choices.chosenPossessionIds) {
          if (ownedSet.has(id) && chosenIds.length < effect.count) {
            chosenIds.push(id);
          }
        }
        consumeChoiceKeys(choiceBox, ["chosenPossessionIds"]);
      } else if (effect.chooser === "random") {
        const pool = [...owned];
        while (chosenIds.length < effect.count && pool.length > 0) {
          const draw = nextIntRouted(nextState.rng, 0, pool.length - 1, { legacyStream: "dice", v3Domain: "combat" });
          nextState = { ...nextState, rng: draw.next };
          const [picked] = pool.splice(draw.value, 1);
          if (picked !== undefined) chosenIds.push(picked.id);
        }
      } else {
        for (const p of owned) {
          if (chosenIds.length < effect.count) chosenIds.push(p.id);
        }
      }

      const nextPoss = { ...requireBoard(nextState).possessions };
      const events: DomainEvent[] = [];
      const nextZone = effect.disposal === "return_to_deck" ? "deck" : "removed";
      for (const id of chosenIds) {
        const p = nextPoss[id];
        if (p === undefined) continue;
        nextPoss[id] = {
          ...p,
          zone: nextZone,
          ownerOperativeId: null,
          declaredInContext: null,
        };
      }
      nextState = {
        ...nextState,
        board: {
          ...requireBoard(nextState),
          possessions: nextPoss,
        },
      };
      for (const id of chosenIds) {
        const ev = appendDomainEvent(nextState, "possession.lost", ctx.actorRole, "public", {
          possessionId: id,
          disposal: effect.disposal,
        });
        nextState = ev.state;
        events.push(ev.event);
      }
      return { state: nextState, sideEffects: [], pendingFrames: [], events };
    }

    case "claim_transport": {
      const recipientId = ctx.actorOperativeId;
      if (recipientId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const op = board.operatives[recipientId];
      if (op === undefined || op.transportId !== null) {
        // Max 1 ship per operative
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }

      const available = Object.values(board.transports)
        .filter((t) => {
          if (t.zone !== "deck" || t.role !== op.role) return false;
          const def = findTransportDef(campaign, t.id);
          if (def === undefined) return false;
          if (def.tags !== undefined && effect.excludeTags.some((tag) => def.tags!.includes(tag))) {
            return false;
          }
          return true;
        })
        .sort((a, b) => compareOrdinal(a.id, b.id));

      if (available.length === 0) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const chosen =
        ctx.choices?.chosenTransportId !== undefined
          ? (available.find((t) => t.id === ctx.choices!.chosenTransportId) ?? available[0]!)
          : available[0]!;
      if (ctx.choices?.chosenTransportId !== undefined) {
        consumeChoiceKeys(choiceBox, ["chosenTransportId"]);
      }

      const nextState: GameState = {
        ...state,
        board: {
          ...board,
          transports: {
            ...board.transports,
            [chosen.id]: {
              ...chosen,
              zone: "on_map",
              environId: op.environId,
              ownerOperativeId: recipientId,
              damaged: false,
            },
          },
          operatives: {
            ...board.operatives,
            [recipientId]: {
              ...op,
              transportId: chosen.id,
            },
          },
        },
      };
      const ev = appendDomainEvent(nextState, "transport.claimed", ctx.actorRole, "public", {
        transportId: chosen.id,
        ownerOperativeId: recipientId,
      });
      return { state: ev.state, sideEffects: [], pendingFrames: [], events: [ev.event] };
    }

    case "damage_transport": {
      const memberIds: readonly OperativeId[] =
        ctx.groupId !== undefined && board.missionGroups[ctx.groupId] !== undefined
          ? board.missionGroups[ctx.groupId]!.memberIds
          : ctx.actorOperativeId !== undefined
            ? [ctx.actorOperativeId]
            : [];
      const ownerOp = memberIds
        .map((id) => board.operatives[id])
        .find((o) => o !== undefined && o.transportId !== null);
      if (ownerOp === undefined || ownerOp.transportId === null) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }
      const tr = board.transports[ownerOp.transportId];
      if (tr === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };

      const nextTransports = { ...board.transports };
      const nextOps = { ...board.operatives };

      if (effect.severity === "destroyed") {
        nextTransports[tr.id] = {
          ...tr,
          zone: "removed",
          environId: null,
          ownerOperativeId: null,
          damaged: true,
        };
        nextOps[ownerOp.id] = { ...ownerOp, transportId: null };
      } else {
        // Damaged: mark damaged (or return to deck if already damaged)
        if (tr.damaged) {
          nextTransports[tr.id] = {
            ...tr,
            zone: "deck",
            environId: null,
            ownerOperativeId: null,
            damaged: false,
          };
          nextOps[ownerOp.id] = { ...ownerOp, transportId: null };
        } else {
          nextTransports[tr.id] = { ...tr, damaged: true };
        }
      }

      const nextState: GameState = {
        ...state,
        board: {
          ...board,
          transports: nextTransports,
          operatives: nextOps,
        },
      };
      const ev = appendDomainEvent(nextState, "transport.damaged", ctx.actorRole, "public", {
        transportId: tr.id,
        severity: effect.severity,
      });
      return { state: ev.state, sideEffects: [], pendingFrames: [], events: [ev.event] };
    }

    case "free_prisoners": {
      if (ctx.environId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const prisoners = getOperativesInEnviron(board, ctx.environId, ctx.actorRole, "prisoner");
      if (prisoners.length === 0) return { state, sideEffects: [], pendingFrames: [], events: [] };

      // R-P2-7: Prompt actor when >1 candidate prisoner exists and not all can be freed
      if (
        ctx.deferPlayerChoices === true &&
        ctx.choices?.chosenOperativeIds === undefined &&
        prisoners.length > effect.maxCount
      ) {
        return {
          state,
          sideEffects: [
            {
              kind: "choose_target_prompt",
              chooserRole: ctx.actorRole,
              targetKind: "prisoner",
              requiredCount: effect.maxCount,
              eligibleTargetIds: prisoners.map((p) => p.id).sort(compareTargets),
            },
          ],
          pendingFrames: [],
          events: [],
        };
      }

      const required = Math.min(effect.maxCount, prisoners.length);
      const chosenIds = ctx.choices?.chosenOperativeIds ?? prisoners.slice(0, required).map((p) => p.id);
      if (ctx.choices?.chosenOperativeIds !== undefined) {
        requireCompleteSelection(chosenIds, prisoners.map((p) => p.id), required);
        consumeChoiceKeys(choiceBox, ["chosenOperativeIds", "chosenUnitIds", "chosenSubvertOptionIndex"]);
      }

      const existingMissionOps = getOperativesInEnviron(
        board,
        ctx.environId,
        ctx.actorRole,
        "mission_stack",
      );
      const inheritDetected = existingMissionOps.some((o) => o.detected);
      const nextOps = { ...board.operatives };
      for (const id of chosenIds) {
        const op = nextOps[id]!;
        nextOps[id] = {
          ...op,
          lane: "mission_stack",
          guardedById: null,
          detected: inheritDetected,
        };
      }
      let nextState: GameState = {
        ...state,
        board: {
          ...board,
          operatives: nextOps,
        },
      };
      const ev = appendDomainEvent(nextState, "prisoners.freed", ctx.actorRole, "public", {
        environId: ctx.environId,
        operativeIds: chosenIds,
      });
      nextState = ev.state;
      return { state: nextState, sideEffects: [], pendingFrames: [], events: [ev.event] };
    }

    case "kill_operatives": {
      let candidates: OperativeId[] = [];
      if (effect.scope === "designated_target") {
        if (board.province && ctx.missionCode === "A") {
          const province = (board as ProvinceBoard).province;
          const targets = Object.values(province.sovereigns ?? {}).filter(s => {
            if (s.assassinated || s.capturedOrRemoved) return false;
            if (!s.activated) return s.homeEnvironId === ctx.environId;
            return s.activeRole === enemyRole && s.location?.kind === "environ" &&
              s.location.environId === ctx.environId && (s.detected ||
                resolveVariants(ctx.ruleContext.ruleset.config).active["VAR-EO-10"]);
          });
          const id = ctx.designatedTargetId ?? ctx.choices?.chosenOperativeIds?.[0] ??
            (ctx.groupId && board.missionGroups[ctx.groupId]?.targetOperativeId);
          if (!id && targets.length && ctx.deferPlayerChoices) {
            const prompt = { kind: "choose_target_prompt", chooserRole: ctx.actorRole,
              targetKind: "operative", provinceTargetKind: "sovereign_assassination", eligibleTargetIds: targets.map(t => t.sovereignId), canPass: false } as const;
            return { state, events: [], pendingFrames: [], sideEffects: [prompt] };
          }
          const target = targets.find(t => t.sovereignId === id);
          if (target) {
            const next = { ...state, board: { ...board, province: { ...province, sovereigns: { ...province.sovereigns,
              [target.sovereignId]: { ...target, activated: false, activeRole: null, assassinated: true, status: "assassinated" as const },
            } } } };
            const ev = appendDomainEvent(next, "sovereign.assassinated", ctx.actorRole, "public", { sovereignId: target.sovereignId });
            return { state: ev.state, events: [ev.event], pendingFrames: [], sideEffects: [] };
          }
        }
        if (ctx.designatedTargetId !== undefined) {
          candidates = [ctx.designatedTargetId];
        }
      } else if (ctx.groupId !== undefined && board.missionGroups[ctx.groupId] !== undefined) {
        candidates = board.missionGroups[ctx.groupId]!.memberIds.filter((id) => {
          const op = board.operatives[id];
          return op !== undefined && op.lane !== "eliminated";
        });
      }

      if (candidates.length === 0) return { state, sideEffects: [], pendingFrames: [], events: [] };

      // R-P2-7: Prompt chooser when >1 candidate exists and non-random subset kill is required
      if (
        ctx.deferPlayerChoices === true &&
        effect.count !== "all" &&
        effect.chooser !== "random" &&
        ctx.choices?.chosenOperativeIds === undefined &&
        candidates.length > effect.count
      ) {
        const chooserRole = resolveChooserRole(effect.chooser, ctx.actorRole);
        return {
          state,
          sideEffects: [
            {
              kind: "choose_target_prompt",
              chooserRole,
              targetKind: "operative",
              requiredCount: effect.count,
              ...(board.province && { targetEffect: "eliminate" }),
              eligibleTargetIds: [...candidates].sort(compareTargets),
            },
          ],
          pendingFrames: [],
          events: [],
        };
      }

      let nextState = state;
      let toKill: OperativeId[] = [];
      if (effect.count === "all") {
        toKill = [...candidates];
      } else if (ctx.choices?.chosenOperativeIds !== undefined) {
        requireCompleteSelection(ctx.choices.chosenOperativeIds, candidates, effect.count);
        toKill = [...ctx.choices.chosenOperativeIds];
        consumeChoiceKeys(choiceBox, ["chosenOperativeIds", "chosenUnitIds", "chosenSubvertOptionIndex"]);
      } else if (effect.chooser === "random") {
        const pool = [...candidates].sort(compareTargets);
        while (toKill.length < effect.count && pool.length > 0) {
          const draw = nextIntRouted(nextState.rng, 0, pool.length - 1, { legacyStream: "dice", v3Domain: "combat" });
          nextState = { ...nextState, rng: draw.next };
          const [picked] = pool.splice(draw.value, 1);
          if (picked !== undefined) toKill.push(picked);
        }
      } else {
        toKill = candidates.slice(0, effect.count);
      }

      const events: DomainEvent[] = [];
      for (const id of toKill) {
        const killed = killOperativeById(nextState, id, ctx);
        nextState = killed.state;
        events.push(...killed.events);
      }
      return { state: nextState, sideEffects: [], pendingFrames: [], events };
    }

    case "heal_operatives": {
      if (ctx.actorOperativeId === undefined) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }
      const actorOp = board.operatives[ctx.actorOperativeId];
      if (
        actorOp === undefined ||
        actorOp.environId === null ||
        (actorOp.lane !== "military_stack" && actorOp.lane !== "mission_stack")
      ) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }
      const stackOps = getOperativesInEnviron(board, actorOp.environId, actorOp.role, actorOp.lane);
      const nextOps = { ...board.operatives };
      const healedIds: OperativeId[] = [];
      for (const op of stackOps) {
        if (op.wounds > 0) {
          const nextWounds = effect.amount === "all" ? 0 : Math.max(0, op.wounds - effect.amount);
          nextOps[op.id] = { ...op, wounds: nextWounds };
          healedIds.push(op.id);
        }
      }
      if (healedIds.length === 0) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const nextState: GameState = {
        ...state,
        board: {
          ...board,
          operatives: nextOps,
        },
      };
      const ev = appendDomainEvent(nextState, "operatives.healed", ctx.actorRole, "public", {
        environId: actorOp.environId,
        lane: actorOp.lane,
        healedIds,
      });
      return { state: ev.state, sideEffects: [], pendingFrames: [], events: [ev.event] };
    }

    case "wound_operative": {
      let candidates: OperativeId[] = [];
      if (effect.target === "active_actor") {
        if (ctx.actorOperativeId !== undefined) candidates = [ctx.actorOperativeId];
      } else if (effect.target === "mission_group") {
        if (ctx.groupId !== undefined && board.missionGroups[ctx.groupId] !== undefined) {
          candidates = board.missionGroups[ctx.groupId]!.memberIds.filter((id) => {
            const o = board.operatives[id];
            return o !== undefined && o.lane === "mission_stack";
          });
        }
      } else if (effect.target === "any_mission_operative_in_environ" && ctx.environId !== undefined) {
        const idSet = new Set<OperativeId>();
        for (const grp of Object.values(board.missionGroups)) {
          if (grp.environId === ctx.environId && grp.role === ctx.actorRole && !grp.aborted) {
            for (const id of grp.memberIds) {
              const o = board.operatives[id];
              if (o !== undefined && o.lane === "mission_stack") idSet.add(id);
            }
          }
        }
        candidates = [...idSet].sort(compareTargets);
      }

      if (candidates.length === 0) return { state, sideEffects: [], pendingFrames: [], events: [] };

      // R-P2-7: Prompt chooser when >1 candidate exists for non-random wound_operative (e.g. accident_wound)
      if (
        ctx.deferPlayerChoices === true &&
        effect.chooser !== "random" &&
        (ctx.choices?.chosenOperativeIds === undefined || ctx.choices.chosenOperativeIds.length === 0) &&
        candidates.length > 1
      ) {
        const chooserRole = resolveChooserRole(effect.chooser, ctx.actorRole);
        return {
          state,
          sideEffects: [
            {
              kind: "choose_target_prompt",
              chooserRole,
              targetKind: "operative",
              ...(board.province && { targetEffect: "wound", requiredCount: 1 }),
              eligibleTargetIds: [...candidates].sort(compareTargets),
            },
          ],
          pendingFrames: [],
          events: [],
        };
      }

      let nextState = state;
      let targetId: OperativeId;
      if (ctx.choices?.chosenOperativeIds?.[0] !== undefined && candidates.includes(ctx.choices.chosenOperativeIds[0])) {
        targetId = ctx.choices.chosenOperativeIds[0];
        consumeChoiceKeys(choiceBox, ["chosenOperativeIds", "chosenUnitIds", "chosenSubvertOptionIndex"]);
      } else if (effect.chooser === "random" && candidates.length > 1) {
        const draw = nextIntRouted(nextState.rng, 0, candidates.length - 1, { legacyStream: "dice", v3Domain: "combat" });
        nextState = { ...nextState, rng: draw.next };
        targetId = candidates[draw.value]!;
      } else {
        targetId = candidates[0]!;
      }

      const op = requireBoard(nextState).operatives[targetId]!;
      const charDef = findCharacterDef(campaign, targetId);
      const nextWounds = op.wounds + effect.wounds;
      const endurance = charDef !== undefined ? getEffectiveEndurance(op, charDef) : 99;

      if (nextWounds >= endurance) {
        const killed = killOperativeById(nextState, targetId, ctx);
        return { state: killed.state, sideEffects: [], pendingFrames: [], events: killed.events };
      }

      nextState = {
        ...nextState,
        board: {
          ...requireBoard(nextState),
          operatives: {
            ...requireBoard(nextState).operatives,
            [targetId]: { ...op, wounds: nextWounds },
          },
        },
      };
      const ev = appendDomainEvent(nextState, "operative.wounded", ctx.actorRole, "public", {
        operativeId: targetId,
        woundsAdded: effect.wounds,
        totalWounds: nextWounds,
      });
      return { state: ev.state, sideEffects: [], pendingFrames: [], events: [ev.event] };
    }

    case "absorb_wounds": {
      let nextState = state;
      if (effect.thenDiscardSource && ctx.sourceId !== undefined) {
        const pos = board.possessions[ctx.sourceId];
        if (pos !== undefined) {
          nextState = {
            ...nextState,
            board: {
              ...board,
              possessions: {
                ...board.possessions,
                [pos.id]: {
                  ...pos,
                  zone: "deck",
                  ownerOperativeId: null,
                  declaredInContext: null,
                },
              },
            },
          };
        }
      }
      return {
        state: nextState,
        sideEffects: [{ kind: "absorb_wounds", count: effect.count, sourceId: ctx.sourceId ?? null }],
        pendingFrames: [],
        events: [],
      };
    }

    case "capture_mission_group": {
      const orbital = board.province && ctx.missionCode === "J" && ctx.planetId !== undefined;
      if (ctx.groupId === undefined || (ctx.environId === undefined && !orbital)) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }
      const group = board.missionGroups[ctx.groupId];
      if (group === undefined || group.isCamp) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }
      if (effect.requireEnemyPresenceInEnviron && ctx.environId !== undefined) {
        const hasEnemyMil = getUnitsInEnviron(board, ctx.environId, enemyRole).length > 0;
        const hasEnemyOps = getOperativesInEnviron(board, ctx.environId, enemyRole).some(
          (o) => o.lane === "military_stack" || o.lane === "mission_stack",
        );
        if (!hasEnemyMil && !hasEnemyOps) {
          return { state, sideEffects: [], pendingFrames: [], events: [] };
        }
      }

      let nextState = state;
      const events: DomainEvent[] = [];
      for (const id of group.memberIds) {
        const captured = captureOperativeById(nextState, id, enemyRole, ctx);
        nextState = captured.state;
        events.push(...captured.events);
      }
      return { state: nextState, sideEffects: [], pendingFrames: [], events };
    }

    case "disable_enemy_operative": {
      if (planetId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const planet = board.planets[planetId];
      if (planet === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };

      const envIds = effect.targetFilter.samePlanet
        ? planet.environIds
        : ctx.environId !== undefined
          ? [ctx.environId]
          : [];

      const candidates: OperativeId[] = [];
      for (const envId of envIds) {
        for (const op of getOperativesInEnviron(board, envId, enemyRole)) {
          if (op.lane !== "military_stack" && op.lane !== "mission_stack") continue;
          if (effect.targetFilter.detected && !isOperativeDetectedForTargeting(op)) continue;
          if (op.disabledThisPhase) continue;
          candidates.push(op.id);
        }
      }
      candidates.sort(compareTargets);
      if (candidates.length === 0) return { state, sideEffects: [], pendingFrames: [], events: [] };

      const targetId =
        ctx.choices?.chosenTargetOperativeId !== undefined &&
        candidates.includes(ctx.choices.chosenTargetOperativeId)
          ? ctx.choices.chosenTargetOperativeId
          : candidates[0]!;
      if (ctx.choices?.chosenTargetOperativeId !== undefined) {
        consumeChoiceKeys(choiceBox, ["chosenTargetOperativeId"]);
      }

      const targetOp = board.operatives[targetId]!;
      const nextState: GameState = {
        ...state,
        board: {
          ...board,
          operatives: {
            ...board.operatives,
            [targetId]: {
              ...targetOp,
              disabledThisPhase: true,
            },
          },
        },
      };
      const ev = appendDomainEvent(nextState, "operative.disabled", ctx.actorRole, "public", {
        operativeId: targetId,
        duration: effect.duration,
      });
      return {
        state: ev.state,
        sideEffects: [{ kind: "disabled_sole_combatant", targetOperativeId: targetId }],
        pendingFrames: [],
        events: [ev.event],
      };
    }

    case "detect_operatives": {
      const nextOps = { ...board.operatives };
      const touchedEnvirons = new Set<string>();

      if (effect.scope === "mission_group" && ctx.groupId !== undefined) {
        const grp = board.missionGroups[ctx.groupId];
        if (grp !== undefined) {
          for (const id of grp.memberIds) {
            const op = nextOps[id];
            if (op !== undefined && op.lane === "mission_stack") {
              nextOps[id] = { ...op, detected: true };
              if (op.environId !== null) touchedEnvirons.add(`${op.environId}:${op.role}`);
            }
          }
        }
      } else if (effect.scope === "phasing_in_environ" && ctx.environId !== undefined) {
        for (const op of getOperativesInEnviron(board, ctx.environId, ctx.actorRole, "mission_stack")) {
          nextOps[op.id] = { ...op, detected: true };
          touchedEnvirons.add(`${ctx.environId}:${ctx.actorRole}`);
        }
      } else if (effect.scope === "enemy_in_environ" && ctx.environId !== undefined) {
        for (const op of getOperativesInEnviron(board, ctx.environId, enemyRole, "mission_stack")) {
          nextOps[op.id] = { ...op, detected: true };
          touchedEnvirons.add(`${ctx.environId}:${enemyRole}`);
        }
      } else if (effect.scope === "enemy_on_planet" && planetId !== undefined) {
        const planet = board.planets[planetId];
        if (planet !== undefined) {
          for (const envId of planet.environIds) {
            for (const op of getOperativesInEnviron(board, envId, enemyRole, "mission_stack")) {
              nextOps[op.id] = { ...op, detected: true };
              touchedEnvirons.add(`${envId}:${enemyRole}`);
            }
          }
        }
      }

      let nextState: GameState = {
        ...state,
        board: {
          ...board,
          operatives: nextOps,
        },
      };
      for (const key of touchedEnvirons) {
        const [envId, role] = key.split(":") as [EnvironId, "insurgent" | "hegemony"];
        nextState = applyEnvironDetectionContagion(nextState, envId, role);
      }
      return { state: nextState, sideEffects: [], pendingFrames: [], events: [] };
    }

    case "trigger_search":
      if (ctx.environId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      return {
        state,
        sideEffects: [
          {
            kind: "trigger_search",
            environId: ctx.environId,
            onlyUnsearchedGroup: effect.onlyUnsearchedGroup,
            allowTwoSearches: effect.allowTwoSearches,
          },
        ],
        pendingFrames: [],
        events: [],
      };

    case "found_attack":
      if (ctx.environId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      return {
        state,
        sideEffects: [
          {
            kind: "found_attack",
            environId: ctx.environId,
            groupId: ctx.groupId ?? null,
            attackers: effect.attackers,
          },
        ],
        pendingFrames: [],
        events: [],
      };

    case "trigger_creature_encounter":
      if (ctx.environId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      return {
        state,
        sideEffects: [
          {
            kind: "trigger_creature_encounter",
            environId: ctx.environId,
            groupId: ctx.groupId ?? null,
            fallbackDroneCount: effect.fallbackDroneCount,
            fallbackRequiresOpponentControl: effect.fallbackRequiresOpponentControl,
          },
        ],
        pendingFrames: [],
        events: [],
      };

    case "trigger_residents_encounter":
      if (ctx.environId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      return {
        state,
        sideEffects: [
          {
            kind: "trigger_residents_encounter",
            environId: ctx.environId,
            groupId: ctx.groupId ?? null,
            ignoreIfInsurgentOnRebelliousPlanet: effect.ignoreIfInsurgentOnRebelliousPlanet,
          },
        ],
        pendingFrames: [],
        events: [],
      };

    case "abort_mission": {
      if (ctx.environId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const nextGroups = { ...board.missionGroups };
      const abortedIds: EntityId[] = [];
      for (const grp of Object.values(board.missionGroups)) {
        if (grp.environId !== ctx.environId || grp.role !== ctx.actorRole || grp.isCamp || grp.aborted) {
          continue;
        }
        if (effect.targetMissionCodes === "all_in_group") {
          if (ctx.groupId !== undefined && grp.id === ctx.groupId) {
            nextGroups[grp.id] = { ...grp, aborted: true };
            abortedIds.push(grp.id);
          }
        } else if (effect.targetMissionCodes.includes(grp.missionCode)) {
          if (ctx.groupId === undefined || grp.id === ctx.groupId) {
            nextGroups[grp.id] = { ...grp, aborted: true };
            abortedIds.push(grp.id);
          }
        }
      }
      if (board.province) {
        let result: EffectExecutionResult = { state, sideEffects: [], events: [], pendingFrames: [] };
        for (const group of Object.values(board.missionGroups).filter(g => abortedIds.includes(g.id)).sort(byCreation)) {
          const aborted = dispatchProvinceAbort(result.state, group, ctx, ctx.eventTags !== undefined);
          result = { ...aborted, events: [...result.events, ...aborted.events],
            sideEffects: [...result.sideEffects, ...aborted.sideEffects],
            pendingFrames: [...result.pendingFrames, ...aborted.pendingFrames] };
        }
        return result;
      }
      if (abortedIds.length === 0) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const nextState: GameState = {
        ...state,
        board: {
          ...board,
          missionGroups: nextGroups,
        },
      };
      const ev = appendDomainEvent(nextState, "mission.aborted", ctx.actorRole, "public", {
        environId: ctx.environId,
        abortedGroupIds: abortedIds,
      });
      return { state: ev.state, sideEffects: [], pendingFrames: [], events: [ev.event] };
    }

    case "negate_mission":
      if (ctx.environId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      return {
        state,
        sideEffects: [{ kind: "negate_mission", environId: ctx.environId, codes: effect.codes }],
        pendingFrames: [],
        events: [],
      };

    case "ignore_event": {
      // Respect uses: "first" reset per Environ Mission Phase
      if (effect.uses === "first" && ctx.environId !== undefined) {
        const env = board.environs[ctx.environId];
        if (env !== undefined) {
          const groupKey = ctx.groupId ?? ctx.actorOperativeId ?? "global";
          const usedTags = env.missionPhaseFlags.usedFirstIgnoreEventTagsByGroup[groupKey] ?? [];
          const matchingTag = effect.eventTags.find(
            (tag) =>
              (ctx.eventTags === undefined || ctx.eventTags.includes(tag)) && !usedTags.includes(tag),
          );
          if (matchingTag === undefined) {
            return {
              state,
              sideEffects: [
                {
                  kind: "ignore_event",
                  eventTags: effect.eventTags,
                  uses: "first",
                  consumed: false,
                },
              ],
              pendingFrames: [],
              events: [],
            };
          }
          const nextState: GameState = {
            ...state,
            board: {
              ...board,
              environs: {
                ...board.environs,
                [ctx.environId]: {
                  ...env,
                  missionPhaseFlags: {
                    ...env.missionPhaseFlags,
                    usedFirstIgnoreEventTagsByGroup: {
                      ...env.missionPhaseFlags.usedFirstIgnoreEventTagsByGroup,
                      [groupKey]: [...usedTags, matchingTag],
                    },
                  },
                },
              },
            },
          };
          return {
            state: nextState,
            sideEffects: [
              {
                kind: "ignore_event",
                eventTags: effect.eventTags,
                uses: "first",
                consumed: true,
              },
            ],
            pendingFrames: [],
            events: [],
          };
        }
      }
      return {
        state,
        sideEffects: [
          {
            kind: "ignore_event",
            eventTags: effect.eventTags,
            uses: effect.uses,
            consumed: true,
          },
        ],
        pendingFrames: [],
        events: [],
      };
    }

    case "modify_stat": {
      const targetOpId = ctx.actorOperativeId;
      if (targetOpId === undefined) return { state, sideEffects: [], pendingFrames: [], events: [] };
      const op = board.operatives[targetOpId];
      const charDef = findCharacterDef(campaign, targetOpId);
      if (op === undefined || charDef === undefined) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }

      const resolvedStat: StatKey =
        effect.stat === "owner_choice" ? (ctx.choices?.chosenStat ?? "combat") : effect.stat;
      if (effect.stat === "owner_choice" && ctx.choices?.chosenStat !== undefined) {
        consumeChoiceKeys(choiceBox, ["chosenStat"]);
      }

      // ERR-19: stimulant_booster cannot boost a 0-rated stat
      if (effect.requireBasePositive === true && getBaseStat(charDef, resolvedStat) <= 0) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }

      const alloc = allocateId(state, "entity", "mod");
      const missionCodeFilter = board.province !== undefined && effect.missionCodeFilter !== undefined
        ? [...new Set(effect.missionCodeFilter)].sort(compareOrdinal)
        : effect.missionCodeFilter;
      const searcherKinds = board.province !== undefined && effect.searcherKinds !== undefined
        ? (["military", "operative"] as const).filter(k => effect.searcherKinds!.includes(k))
        : effect.searcherKinds;
      const modifier: ActiveStatModifier = {
        id: alloc.id,
        sourceId: ctx.sourceId ?? alloc.id,
        stat: resolvedStat,
        delta: effect.delta,
        duration: effect.duration,
        ...(effect.duration === "until_next_same_segment"
          ? { expiresAtTurn: state.turn + 1, expiresAtPhase: state.phase }
          : {}),
        ...(effect.combatSide !== undefined ? { combatSide: effect.combatSide } : {}),
        ...(effect.combatModeFilter !== undefined ? { combatModeFilter: effect.combatModeFilter } : {}),
        ...(searcherKinds !== undefined ? { searcherKinds } : {}),
        ...(missionCodeFilter !== undefined ? { missionCodeFilter } : {}),
        appliesTo: effect.appliesTo,
        ...(effect.stage !== undefined ? { stage: effect.stage } : {}),
        ...(effect.includeBoostableTraits !== undefined
          ? { includeBoostableTraits: effect.includeBoostableTraits }
          : {}),
      };

      const nextBoard = requireBoard(alloc.state);
      const nextState: GameState = {
        ...alloc.state,
        board: {
          ...nextBoard,
          operatives: {
            ...nextBoard.operatives,
            [targetOpId]: {
              ...op,
              activeModifiers: [...op.activeModifiers, modifier],
            },
          },
        },
      };
      return { state: nextState, sideEffects: [], pendingFrames: [], events: [] };
    }

    case "scale_stat":
      return {
        state,
        sideEffects: [
          {
            kind: "scale_stat",
            target: effect.target,
            numerator: effect.numerator,
            denominator: effect.denominator,
            rounding: effect.rounding,
          },
        ],
        pendingFrames: [],
        events: [],
      };

    case "override_rule_flag":
      return {
        state,
        sideEffects: [{ kind: "override_rule_flag", flag: effect.flag }],
        pendingFrames: [],
        events: [],
      };

    case "summon_sovereign": {
      if (planetId === undefined) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }
      const planet = board.planets[planetId];
      if (planet === undefined) {
        return { state, sideEffects: [], pendingFrames: [], events: [] };
      }
      let planetDef: { readonly sovereignId?: EntityId } | undefined;
      let parentSystem: { readonly provinceId?: EntityId; readonly planets: readonly { readonly id: PlanetId }[] } | undefined;
      for (const sys of campaign.galaxy.systems) {
        const found = sys.planets.find((p) => p.id === planetId);
        if (found !== undefined) {
          planetDef = found;
          parentSystem = sys;
          break;
        }
      }
      const sovereignId = (board.province && campaign.sovereigns?.find(s =>
        s.homePlanetId === planetId && s.homeEnvironId === ctx.environId)?.id) ?? planetDef?.sovereignId ?? null;
      const sovereignDef =
        sovereignId !== null
          ? campaign.sovereigns?.find((s) => s.id === sovereignId) ??
            campaign.characters.find((c) => c.id === sovereignId && c.sovereignConfig !== undefined)
          : undefined;
      const sovConfig = sovereignDef?.sovereignConfig;
      if (sovereignId === null || sovConfig === undefined) {
        return {
          state,
          sideEffects: [
            {
              kind: "summon_sovereign",
              planetId,
              sovereignId,
              activated: false,
              triggersRebellion: false,
            },
          ],
          pendingFrames: [],
          events: [],
        };
      }
      const activatedSovereigns = board.activatedSovereignIds ?? [];
      if (activatedSovereigns.includes(sovereignId)) {
        return {
          state,
          sideEffects: [
            {
              kind: "summon_sovereign",
              planetId,
              sovereignId,
              activated: false,
              triggersRebellion: false,
            },
          ],
          pendingFrames: [],
          events: [],
        };
      }
      if (!sovConfig.alignmentEligibility.includes(ctx.actorRole)) {
        return {
          state,
          sideEffects: [
            {
              kind: "summon_sovereign",
              planetId,
              sovereignId,
              activated: false,
              triggersRebellion: false,
            },
          ],
          pendingFrames: [],
          events: [],
        };
      }
      const regionPlanetIds = new Set<PlanetId>();
      const targetProvinceId = sovConfig.provinceId ?? parentSystem?.provinceId;
      for (const sys of campaign.galaxy.systems) {
        if (targetProvinceId !== undefined ? sys.provinceId === targetProvinceId : sys === parentSystem) {
          for (const p of sys.planets) {
            regionPlanetIds.add(p.id);
          }
        }
      }
      let controlledOrRebelliousCount = 0;
      for (const pid of regionPlanetIds) {
        const pState = board.planets[pid];
        if (pState === undefined) continue;
        const ctrl = getActualController(board, pid);
        if (
          ctrl === ctx.actorRole ||
          (ctx.actorRole === "insurgent" && pState.controlState === "rebellion")
        ) {
          controlledOrRebelliousCount += 1;
        }
      }
      if (board.province ? !evaluateCondition({ kind: "sovereign_eligible" }, state, ctx)
        : controlledOrRebelliousCount < sovConfig.activationThreshold) {
        return {
          state,
          sideEffects: [
            {
              kind: "summon_sovereign",
              planetId,
              sovereignId,
              activated: false,
              triggersRebellion: false,
            },
          ],
          pendingFrames: [],
          events: [],
        };
      }
      let nextState = state;
      const beforeLoyalty = planet.loyalty;
      const afterLoyalty = isLoyaltyLocked(planet.controlState)
        ? beforeLoyalty
        : shiftLoyaltyValue(beforeLoyalty, 1, "toward_actor", ctx.actorRole);
      const nextActivatedSovereigns = [...activatedSovereigns, sovereignId];
      nextState = {
        ...state,
        board: {
          ...board,
          activatedSovereignIds: nextActivatedSovereigns,
          ...(board.province && { province: activateSovereign(board as ProvinceBoard, sovereignId, ctx.actorRole) }),
          ...(afterLoyalty !== beforeLoyalty
            ? {
                planets: {
                  ...board.planets,
                  [planetId]: {
                    ...planet,
                    loyalty: afterLoyalty,
                  },
                },
              }
            : {}),
        },
      };
      if (afterLoyalty !== beforeLoyalty) {
        nextState = enforceCampRemovalForPlanet(nextState, planetId);
      }
      const ev = appendDomainEvent(nextState, "sovereign.summoned", ctx.actorRole, "public", {
        planetId,
        sovereignId,
        beforeLoyalty,
        afterLoyalty,
        triggersRebellion: false,
      });
      return {
        state: ev.state,
        sideEffects: [
          {
            kind: "summon_sovereign",
            planetId,
            sovereignId,
            activated: true,
            triggersRebellion: false,
          },
        ],
        pendingFrames: [],
        events: [ev.event],
      };
    }

    case "adjust_resource": {
      const targetRole =
        effect.target === "actor"
          ? ctx.actorRole
          : effect.target === "opponent"
            ? enemyRole
            : effect.target;
      const defaultCap = targetRole === "insurgent" ? 199 : 99;
      const configuredCap = campaign.factions.factions.find(
        (f) => f.role === targetRole,
      )?.resourceCap;
      const cap =
        typeof configuredCap === "number" && Number.isFinite(configuredCap) && configuredCap >= 0
          ? configuredCap
          : defaultCap;
      if (board.province && effect.currency === "force_points") {
        const province = (board as ProvinceBoard).province;
        const before = getAuthoritativeForcePoints(province, targetRole);
        const updated = adjustProvinceForcePoints(province, targetRole, effect.delta, cap);
        const after = getAuthoritativeForcePoints(updated, targetRole);
        const ev = appendDomainEvent({ ...state, board: { ...board, province: updated } },
          "resource.public_adjustment", ctx.actorRole, "public", { role: targetRole, currency: effect.currency, delta: effect.delta });
        return { state: ev.state, events: [ev.event], pendingFrames: [], sideEffects: [
          { kind: "adjust_resource", role: targetRole, currency: effect.currency, delta: effect.delta, before, after, cap },
        ] };
      }
      const balances =
        effect.currency === "force_points"
          ? (board.forcePointsByRole ?? { insurgent: 0, hegemony: 0 })
          : (board.resourcesByRole ?? { insurgent: 0, hegemony: 0 });
      const before = balances[targetRole] ?? 0;
      const after = Math.max(0, Math.min(cap, before + effect.delta));
      const updatedBalances = {
        ...balances,
        [targetRole]: after,
      };
      const nextState: GameState = {
        ...state,
        board: {
          ...board,
          ...(effect.currency === "force_points"
            ? { forcePointsByRole: updatedBalances }
            : { resourcesByRole: updatedBalances }),
        },
      };
      const effectiveHqMode =
        ctx.ruleContext.ruleset.hqMode ?? ctx.ruleContext.ruleset.config.hqMode ?? "disabled";
      const visibility =
        targetRole === "insurgent" && effectiveHqMode === "relocatable_extension"
          ? "insurgent"
          : "public";
      const ev = appendDomainEvent(nextState, "resource.adjusted", ctx.actorRole, visibility, {
        role: targetRole,
        currency: effect.currency,
        delta: effect.delta,
        before,
        after,
        cap,
      });
      return {
        state: ev.state,
        sideEffects: [
          {
            kind: "adjust_resource",
            role: targetRole,
            currency: effect.currency,
            delta: effect.delta,
            before,
            after,
            cap,
          },
        ],
        pendingFrames: [],
        events: [ev.event],
      };
    }

    case "open_atrocity_opportunity": {
      // Tier 3 Galactic mechanic; safe no-op on Tier 1 Star System and Tier 2 Province.
      return {
        state,
        sideEffects: [],
        pendingFrames: [],
        events: [],
      };
    }
  }
}

const INTERRUPT_SIDE_EFFECT_KINDS: ReadonlySet<EffectSideEffect["kind"]> = new Set([
  "trigger_search",
  "found_attack",
  "trigger_creature_encounter",
  "trigger_residents_encounter",
]);

function executeEffectsInternal(
  effects: readonly Effect[],
  state: GameState,
  ctx: EffectEvalContext,
  choiceBox: MutableChoiceBox,
): EffectExecutionResult {
  let currentState = state;
  const sideEffects: EffectSideEffect[] = [];
  const pendingFrames: ResolutionFrame[] = [];
  const events: DomainEvent[] = [];

  for (let idx = 0; idx < effects.length; idx += 1) {
    const effect = effects[idx]!;
    const stepCtx = withBoxChoices(ctx, choiceBox);
    const res = executeSingleEffect(effect, currentState, stepCtx, choiceBox);
    currentState = res.state;
    sideEffects.push(...res.sideEffects);
    pendingFrames.push(...res.pendingFrames);
    events.push(...res.events);
    const pausedForPrompt = res.sideEffects.some(
      (se) =>
        se.kind === "choose_option_prompt" ||
        se.kind === "choose_target_prompt" ||
        se.kind === "reward_assign_prompt",
    );
    const pausedForInterrupt =
      ctx.deferInterrupts === true &&
      res.sideEffects.some((se) => INTERRUPT_SIDE_EFFECT_KINDS.has(se.kind));
    if (pausedForPrompt || pausedForInterrupt) {
      const tail = effects.slice(idx + 1);
      const remainingEffects: readonly Effect[] =
        res.remainingEffects !== undefined
          ? [...res.remainingEffects, ...tail]
          : pausedForPrompt
            ? [effect, ...tail]
            : tail;
      return {
        state: currentState,
        sideEffects,
        pendingFrames,
        events,
        remainingEffects,
        ...(ctx.boundBaseController !== undefined
          ? { boundBaseController: ctx.boundBaseController }
          : {}),
      };
    }
  }

  return {
    state: currentState,
    sideEffects,
    pendingFrames,
    events,
    ...(ctx.boundBaseController !== undefined
      ? { boundBaseController: ctx.boundBaseController }
      : {}),
  };
}

/**
 * Executes an enclosing `effects[]` list with atomic base-owner binding:
 * `boundBaseController` is resolved ONCE when the enclosing list begins and remains
 * bound for all effects in the list (so `2 S` Sabotage setting a base `down` does not
 * cancel its own `-1` level reduction if control shifts to `"neither"` mid-list).
 */
export function executeEffects(
  effects: readonly Effect[],
  state: GameState,
  ctx: EffectEvalContext,
): EffectExecutionResult {
  const board = requireBoard(state);
  const planetId =
    ctx.planetId ?? (ctx.environId !== undefined ? findPlanetIdForEnviron(board, ctx.environId) : undefined);

  const boundBaseController: ActualController | undefined =
    ctx.boundBaseController ??
    (planetId !== undefined ? getActualController(board, planetId) : undefined);

  const choiceBox: MutableChoiceBox = {
    current: cloneEffectChoices(ctx.choices),
  };

  const boundCtx: EffectEvalContext =
    boundBaseController !== undefined ? { ...ctx, boundBaseController } : ctx;

  return executeEffectsInternal(effects, state, boundCtx, choiceBox);
}

/**
 * Expires temporary stat modifiers (e.g. stimulant_booster `until_next_same_segment`)
 * and re-checks Endurance for wounded operatives (RUL-18).
 */
export function expireModifiersForPhase(
  state: GameState,
  durationsToExpire: readonly ActiveStatModifier["duration"][],
  ctx: EffectEvalContext,
): { readonly state: GameState; readonly events: readonly DomainEvent[] } {
  const board = requireBoard(state);
  const { campaign } = ctx.ruleContext;
  let nextState = state;
  const events: DomainEvent[] = [];
  const killedIds: OperativeId[] = [];

  const nextOps = { ...board.operatives };
  for (const op of Object.values(board.operatives)) {
    if (op.activeModifiers.length === 0) continue;
    const remaining = op.activeModifiers.filter((mod) => {
      if (durationsToExpire.includes(mod.duration)) {
        if (mod.duration === "until_next_same_segment") {
          if (mod.expiresAtTurn !== undefined && state.turn > mod.expiresAtTurn) {
            return false;
          }
          return !(mod.expiresAtTurn === state.turn && mod.expiresAtPhase === state.phase);
        }
        return false;
      }
      return true;
    });
    if (remaining.length !== op.activeModifiers.length) {
      const updatedOp = { ...op, activeModifiers: remaining };
      nextOps[op.id] = updatedOp;
      // RUL-18: re-check wounds >= endurance when temporary Endurance expires
      const charDef = findCharacterDef(campaign, op.id);
      if (
        charDef !== undefined &&
        (updatedOp.lane === "military_stack" || updatedOp.lane === "mission_stack") &&
        updatedOp.wounds >= getEffectiveEndurance(updatedOp, charDef)
      ) {
        killedIds.push(op.id);
      }
    }
  }

  nextState = {
    ...nextState,
    board: {
      ...board,
      operatives: nextOps,
    },
  };

  for (const id of killedIds.sort(board.province ? (a, b) => byCreation(board.operatives[a]!, board.operatives[b]!) : compareOrdinal)) {
    const killed = killOperativeById(nextState, id, ctx);
    nextState = killed.state;
    events.push(...killed.events);
  }

  return { state: nextState, events };
}

export { resolveChooserRole };

function activateSovereign(board: ProvinceBoard, id: EntityId, role: OperativeState["role"]) {
  const { province } = board;
  const sovereign = province.sovereigns[id];
  return sovereign ? { ...province, sovereigns: { ...province.sovereigns,
    [id]: { ...sovereign, activated: true, status: "summoned" as const, controller: role, activeRole: role,
      ...(sovereign.homeEnvironId && { location: { kind: "environ" as const, environId: sovereign.homeEnvironId } }) } } } : province;
}

export function adjustProvinceForcePoints(province: ProvinceBoard["province"], role: OperativeState["role"],
  delta: number, cap: number) {
  if (delta >= 0) return creditProvinceForcePoints(province, role, delta, cap);
  const debit = debitProvinceForcePoints(province, role, Math.min(-delta, getAuthoritativeForcePoints(province, role)));
  if (!debit.ok) throw new RangeError(debit.message);
  return debit.state;
}
