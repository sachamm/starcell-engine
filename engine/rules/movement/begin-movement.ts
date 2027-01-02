import { compareOrdinal } from "../../core/canonical.js";
import type {
  EntityId,
  EnvironId,
  OperativeId,
  PdbLevel,
  PlanetId,
  Role,
  UnitId,
} from "../../core/ids.js";
import type {
  GameState,
  OperativeState,
  PlanetState,
  QueuedReinforcement,
  StarSystemBoardState,
  UnitState,
} from "../../core/state.js";
import { resolveEffectiveUnitTemplate } from "../../core/unit-resolve.js";
import type { RuleContext } from "../contracts.js";
import {
  allocateEntityId,
  appendDomainEvent,
  evaluatePlanetControl,
  findEnvironDef,
  findScenarioDef,
  findUnitTemplate,
  getActualController,
  getOnMapUnitsInEnviron,
  opponentOf,
  requireBoard,
} from "../politics/state-helpers.js";
import { computeEnvironStackingUsage, type StackingUnit } from "../queries/stacking.js";

function buildProvinceStackingUnits(
  board: StarSystemBoardState,
  context: RuleContext,
): readonly StackingUnit[] {
  return Object.values(board.units).map((u) => {
    const rawTpl = findUnitTemplate(context.campaign, u.templateId);
    const effective =
      rawTpl !== undefined
        ? resolveEffectiveUnitTemplate(rawTpl, context.ruleset.config.tier)
        : undefined;
    return {
      id: u.id,
      role: u.role,
      status: u.status,
      environId: u.environId,
      ...(effective?.unitClass !== undefined ? { unitClass: effective.unitClass } : {}),
      ...(u.carrierUnitId !== undefined ? { carrierUnitId: u.carrierUnitId } : {}),
    };
  });
}

/**
 * Places previously withheld Insurgent rebellion units strictly back into their
 * originating Environ whenever stacking allows, regardless of enemy military
 * presence or planet control (SS-POL-07: never forfeited).
 */
export function placeWithheldRebellionUnits(
  state: GameState,
  context: RuleContext,
  role: Role,
): GameState {
  const board = requireBoard(state);
  const rawWithheld = Object.values(board.units).filter(
    (u) => u.role === role && u.status === "withheld" && u.originEnvironId !== null,
  );
  const withheldUnits =
    board.province !== undefined
      ? [...rawWithheld].sort((a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0))
      : [...rawWithheld].sort((a, b) => compareOrdinal(a.id, b.id));

  if (withheldUnits.length === 0) {
    return state;
  }

  let nextState = state;
  for (const unit of withheldUnits) {
    const currentBoard = requireBoard(nextState);
    const originId = unit.originEnvironId!;
    const envDef = findEnvironDef(context.campaign, originId);
    if (envDef === undefined) {
      continue;
    }
    const existingCount =
      currentBoard.province !== undefined
        ? computeEnvironStackingUsage(buildProvinceStackingUnits(currentBoard, context), originId, role)
        : getOnMapUnitsInEnviron(currentBoard, originId, role).length;
    if (existingCount >= envDef.size) {
      continue;
    }
    nextState = {
      ...nextState,
      board: {
        ...currentBoard,
        units: {
          ...currentBoard.units,
          [unit.id]: {
            ...unit,
            status: "on_map",
            environId: originId,
          },
        },
      },
    };
    nextState = appendDomainEvent(nextState, {
      kind: "rebellion.withheld_placed",
      actorRole: role,
      visibility: "public",
      payload: {
        unitId: unit.id,
        templateId: unit.templateId,
        environId: originId,
      },
    });
  }

  return nextState;
}

/**
 * Returns whether `role` is eligible to flip `planetId`'s down defense base up on `turn`.
 * - Insurgent: odd turns, on `insurgent_controlled` OR `rebellion` with Note 2 (zero Hegemony military).
 * - Hegemony: even turns, on a planet actually controlled by Hegemony.
 */
export function canRepairDefenseBase(
  state: GameState,
  context: RuleContext,
  role: Role,
  planetId: PlanetId,
): boolean {
  if (context.ruleset.config.tier !== "star_system") {
    return false;
  }
  const board = requireBoard(state);
  const planet = board.planets[planetId];
  if (planet === undefined || planet.pdbStatus !== "down") {
    return false;
  }
  const isOddTurn = state.turn % 2 === 1;
  const control = evaluatePlanetControl(board, planetId, context.ruleset.config);
  if (role === "insurgent") {
    if (!isOddTurn) return false;
    return (
      planet.controlState === "insurgent_controlled" ||
      control.note2InsurgentOddRepair
    );
  }
  if (isOddTurn) return false;
  return control.actualController === "hegemony";
}

/**
 * Checks whether `environId` is a legal reinforcement destination for `role` (SS-SCN-02):
 * - Planet actually controlled by `role` (even with enemy military), OR
 * - Planet actually controlled by opponent ONLY if zero enemy military in that Environ
 *   (NEVER uncontrolled `"neither"` planets),
 * - And obeys stacking limit (`friendlyUnits < environ.size`).
 */
export function isLegalReinforcementEnviron(
  state: GameState,
  context: RuleContext,
  role: Role,
  environId: EnvironId,
): boolean {
  const board = requireBoard(state);
  const envState = board.environs[environId];
  const envDef = findEnvironDef(context.campaign, environId);
  if (envState === undefined || envDef === undefined) {
    return false;
  }
  const controller = getActualController(
    board,
    envState.planetId,
    context.ruleset.config,
  );
  if (controller === "neither") {
    return false;
  }
  if (controller === opponentOf(role)) {
    const enemyUnits = getOnMapUnitsInEnviron(board, environId, opponentOf(role));
    if (enemyUnits.length > 0) {
      return false;
    }
  }
  const friendlyUnits = getOnMapUnitsInEnviron(board, environId, role);
  return friendlyUnits.length < envDef.size;
}

/**
 * Collects all reinforcements due at this `ops.begin_movement` for `role`:
 * scheduled turn-triggered reinforcements plus any queued rebellion-triggered reinforcements.
 */
export function collectDueReinforcements(
  state: GameState,
  context: RuleContext,
  role: Role,
): readonly QueuedReinforcement[] {
  const board = requireBoard(state);
  const scenario = findScenarioDef(context.campaign, state.scenarioId);
  const due: QueuedReinforcement[] = [];

  for (const r of scenario.reinforcements) {
    if (r.role !== role) continue;
    if (r.trigger.kind === "on_turns" && r.trigger.turns.includes(state.turn)) {
      const entry: QueuedReinforcement =
        r.alternateIfPdbRepairedUnitTemplateId !== undefined
          ? {
              id: `${r.id}_t${state.turn}`,
              role,
              unitTemplateId: r.unitTemplateId,
              count: r.count,
              alternateIfPdbRepairedUnitTemplateId: r.alternateIfPdbRepairedUnitTemplateId,
              source: "turn",
            }
          : {
              id: `${r.id}_t${state.turn}`,
              role,
              unitTemplateId: r.unitTemplateId,
              count: r.count,
              source: "turn",
            };
      due.push(entry);
    }
  }

  for (const q of board.queuedReinforcements) {
    if (q.role === role) {
      due.push(q);
    }
  }

  return due;
}

export interface BeginMovementPayload {
  readonly repairBaseId?: PlanetId | null;
  readonly voluntaryReductions?: readonly {
    readonly planetId: PlanetId;
    readonly newLevel: PdbLevel;
  }[];
  readonly placements?: readonly {
    readonly reinforcementId: EntityId;
    readonly environId: EnvironId;
  }[];
}

/**
 * Atomically executes the composite `ops.begin_movement` decision:
 * 1. Optional PDB reactivation (1 down base matching turn parity & control rules).
 * 2. Optional voluntary PDB level reductions (RUL-10 / ERR-14).
 * 3. Scenario & queued rebellion reinforcement placements (with PDB-repair downgrade and forfeit rule).
 */
export function applyBeginMovementDecision(
  state: GameState,
  context: RuleContext,
  role: Role,
  payload: BeginMovementPayload,
): GameState {
  let nextState = state;
  const dueReinforcements = collectDueReinforcements(nextState, context, role);
  const repairedBaseId = payload.repairBaseId ?? null;

  // 1. Base reactivation
  if (repairedBaseId !== null) {
    if (!canRepairDefenseBase(nextState, context, role, repairedBaseId)) {
      throw new Error(`Illegal defense base repair on planet "${repairedBaseId}" for ${role}.`);
    }
    const board = requireBoard(nextState);
    const planet = board.planets[repairedBaseId]!;
    const updatedPlanet: PlanetState = { ...planet, pdbStatus: "up" };
    nextState = {
      ...nextState,
      board: {
        ...board,
        planets: { ...board.planets, [repairedBaseId]: updatedPlanet },
      },
    };
    nextState = appendDomainEvent(nextState, {
      kind: "pdb.repaired",
      actorRole: role,
      visibility: "public",
      payload: { planetId: repairedBaseId, pdbLevel: updatedPlanet.pdbLevel },
    });
  }

  // 2. Voluntary level reductions (RUL-10 / ERR-14)
  for (const red of payload.voluntaryReductions ?? []) {
    const board = requireBoard(nextState);
    const planet = board.planets[red.planetId];
    if (planet === undefined) {
      throw new Error(`Unknown planet "${red.planetId}" for voluntary PDB reduction.`);
    }
    const controller = getActualController(board, red.planetId, context.ruleset.config);
    if (controller !== role) {
      throw new Error(`Role "${role}" does not control "${red.planetId}" to reduce PDB.`);
    }
    if (red.newLevel >= planet.pdbLevel || red.newLevel < 0) {
      throw new Error(`Invalid voluntary PDB reduction from ${planet.pdbLevel} to ${red.newLevel}.`);
    }
    nextState = {
      ...nextState,
      board: {
        ...board,
        planets: {
          ...board.planets,
          [red.planetId]: { ...planet, pdbLevel: red.newLevel },
        },
      },
    };
    nextState = appendDomainEvent(nextState, {
      kind: "pdb.voluntary_reduction",
      actorRole: role,
      visibility: "public",
      payload: {
        planetId: red.planetId,
        fromLevel: planet.pdbLevel,
        toLevel: red.newLevel,
      },
    });
  }

  // 3. Reinforcements (with PDB-repair downgrade and forfeit rule)
  const remainingCounts = new Map<EntityId, { readonly def: QueuedReinforcement; remaining: number }>();
  for (const r of dueReinforcements) {
    remainingCounts.set(r.id, { def: r, remaining: r.count });
  }

  for (const placement of payload.placements ?? []) {
    const bucket = remainingCounts.get(placement.reinforcementId);
    if (bucket === undefined || bucket.remaining <= 0) {
      throw new Error(`Reinforcement "${placement.reinforcementId}" is not available.`);
    }
    if (!isLegalReinforcementEnviron(nextState, context, role, placement.environId)) {
      throw new Error(
        `Environ "${placement.environId}" is not a legal reinforcement destination for ${role}.`,
      );
    }

    const templateId =
      repairedBaseId !== null && bucket.def.alternateIfPdbRepairedUnitTemplateId !== undefined
        ? bucket.def.alternateIfPdbRepairedUnitTemplateId
        : bucket.def.unitTemplateId;
    const tpl = findUnitTemplate(context.campaign, templateId);
    const revealed = tpl?.hiddenStrength === true ? false : true;

    const board = requireBoard(nextState);
    const { entityId, allocators } = allocateEntityId(board, `unit_${role}`);
    const newUnit: UnitState = {
      id: entityId as UnitId,
      templateId,
      role,
      environId: placement.environId,
      status: "on_map",
      originEnvironId: null,
      movedThisSegment: false,
      reactedThisSegment: false,
      revealed,
    };

    nextState = {
      ...nextState,
      board: {
        ...board,
        allocators,
        units: { ...board.units, [newUnit.id]: newUnit },
      },
    };
    nextState = appendDomainEvent(nextState, {
      kind: "reinforcement.placed",
      actorRole: role,
      visibility: "public",
      payload: {
        unitId: revealed ? newUnit.id : null,
        templateId: revealed ? templateId : null,
        environId: placement.environId,
        downgradedByPdbRepair:
          repairedBaseId !== null &&
          bucket.def.alternateIfPdbRepairedUnitTemplateId !== undefined,
      },
    });
    bucket.remaining -= 1;
  }

  // Any unplaced due reinforcements are forfeited; remove processed queued reinforcements for `role`.
  const boardAfter = requireBoard(nextState);
  const remainingQueue = boardAfter.queuedReinforcements.filter((q) => q.role !== role);
  if (remainingQueue.length !== boardAfter.queuedReinforcements.length) {
    nextState = {
      ...nextState,
      board: {
        ...boardAfter,
        queuedReinforcements: remainingQueue,
      },
    };
  }

  for (const [id, bucket] of remainingCounts.entries()) {
    if (bucket.remaining > 0) {
      nextState = appendDomainEvent(nextState, {
        kind: "reinforcement.forfeited",
        actorRole: role,
        visibility: "public",
        payload: {
          reinforcementId: id,
          role,
          forfeitedCount: bucket.remaining,
        },
      });
    }
  }

  return nextState;
}

/**
 * Freely reassigns guarded prisoners among friendly operatives or military units in the same Environ (SS-CUS-01).
 */
export function applyPrisonerReassignment(
  state: GameState,
  role: Role,
  assignments: readonly { readonly prisonerId: OperativeId; readonly guardId: EntityId }[],
): GameState {
  if (assignments.length === 0) {
    return state;
  }
  const board = requireBoard(state);
  const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };

  for (const { prisonerId, guardId } of assignments) {
    const prisoner = nextOps[prisonerId];
    if (
      prisoner === undefined ||
      prisoner.lane !== "prisoner" ||
      prisoner.role === role ||
      prisoner.environId === null
    ) {
      throw new Error(`Invalid prisoner "${prisonerId}" for reassignment by ${role}.`);
    }
    const guardOp = nextOps[guardId];
    const guardUnit = board.units[guardId];
    const validGuardOp =
      guardOp !== undefined &&
      guardOp.role === role &&
      guardOp.environId === prisoner.environId &&
      (guardOp.lane === "mission_stack" || guardOp.lane === "military_stack");
    const validGuardUnit =
      guardUnit !== undefined &&
      guardUnit.role === role &&
      guardUnit.status === "on_map" &&
      guardUnit.environId === prisoner.environId;

    if (!validGuardOp && !validGuardUnit) {
      throw new Error(
        `Guard "${guardId}" is not a valid co-located ${role} guard for prisoner "${prisonerId}".`,
      );
    }
    nextOps[prisonerId] = { ...prisoner, guardedById: guardId };
  }

  return {
    ...state,
    board: {
      ...board,
      operatives: nextOps,
    },
  };
}
