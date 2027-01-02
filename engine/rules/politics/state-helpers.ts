import { checkedIncrementSafeInt } from "../../core/allocators.js";
import type {
  CampaignPack,
  CharacterDef,
  EnvironDef,
  PlanetDef,
  ScenarioDef,
  TransportDef,
  UnitTemplateDef,
} from "../../core/campaign.js";
import { compareOrdinal, deepCloneJson } from "../../core/canonical.js";
import type { RulesetConfig } from "../../core/config.js";
import type { DecisionKind, DecisionPrompt } from "../../core/decisions.js";
import type { DomainEvent, RevealGrant, RevealGrantExpiry } from "../../core/events.js";
import type {
  ActualController,
  EntityId,
  EnvironId,
  GrantId,
  OperativeId,
  PlanetId,
  PromptId,
  Role,
  TransportId,
  UnitId,
  UnitTemplateId,
} from "../../core/ids.js";
import {
  expireRevealGrants as expireCoreRevealGrants,
  type RevealExpiryTrigger,
} from "../../core/projection/military.js";
import type {
  GameState,
  OperativeState,
  PlanetState,
  SequenceAllocators,
  StarSystemBoardState,
  UnitState,
} from "../../core/state.js";
import { resolveEffectiveUnitTemplate } from "../../core/unit-resolve.js";
import { clearDanglingPrisonerGuards } from "../effects/helpers.js";
import { shouldKeepMobileRevealed } from "../policies/index.js";
import {
  classifyMilitaryPresence,
  lookupPlanetControlCell,
  type PlanetControlCell,
} from "../tables/planet-control.js";

export function opponentOf(role: Role): Role {
  return role === "insurgent" ? "hegemony" : "insurgent";
}

export function requireBoard(state: GameState): StarSystemBoardState {
  if (state.board === undefined) {
    throw new Error("GameState is missing initialized StarSystemBoardState.");
  }
  return state.board;
}

export function findScenarioDef(campaign: CampaignPack, scenarioId: string): ScenarioDef {
  const scenario = campaign.scenarios.find((s) => s.id === scenarioId);
  if (scenario === undefined) {
    throw new Error(`Scenario "${scenarioId}" not found in campaign "${campaign.manifest.id}".`);
  }
  return scenario;
}

export function findPlanetDef(campaign: CampaignPack, planetId: PlanetId): PlanetDef | undefined {
  for (const sys of campaign.galaxy.systems) {
    for (const p of sys.planets) {
      if (p.id === planetId) {
        return p;
      }
    }
  }
  return undefined;
}

export function findEnvironDef(campaign: CampaignPack, environId: EnvironId): EnvironDef | undefined {
  for (const sys of campaign.galaxy.systems) {
    for (const p of sys.planets) {
      for (const e of p.environs) {
        if (e.id === environId) {
          return e;
        }
      }
    }
  }
  return undefined;
}

export function findUnitTemplate(
  campaign: CampaignPack,
  templateId: UnitTemplateId,
): UnitTemplateDef | undefined {
  return campaign.units.find((u) => u.id === templateId);
}

export function findCharacterDef(
  campaign: CampaignPack,
  operativeId: OperativeId,
): CharacterDef | undefined {
  return campaign.characters.find((c) => c.id === operativeId);
}

export function findTransportDef(
  campaign: CampaignPack,
  transportId: TransportId,
): TransportDef | undefined {
  return campaign.possessions.transports.find((t) => t.id === transportId);
}

export function cloneState(state: GameState): GameState {
  return deepCloneJson(state);
}

export function allocatePromptId(board: StarSystemBoardState): {
  readonly promptId: PromptId;
  readonly allocators: SequenceAllocators;
} {
  const seq = board.allocators.nextPromptSeq;
  return {
    promptId: `prompt_${seq}`,
    allocators: { ...board.allocators, nextPromptSeq: checkedIncrementSafeInt(seq, "nextPromptSeq") },
  };
}

export function allocateFrameId(board: StarSystemBoardState, prefix: string): {
  readonly frameId: string;
  readonly allocators: SequenceAllocators;
} {
  const seq = board.allocators.nextFrameSeq;
  return {
    frameId: `${prefix}_${seq}`,
    allocators: { ...board.allocators, nextFrameSeq: checkedIncrementSafeInt(seq, "nextFrameSeq") },
  };
}

export function allocateGrantId(board: StarSystemBoardState): {
  readonly grantId: GrantId;
  readonly allocators: SequenceAllocators;
} {
  const seq = board.allocators.nextGrantSeq;
  return {
    grantId: `grant_${seq}`,
    allocators: { ...board.allocators, nextGrantSeq: checkedIncrementSafeInt(seq, "nextGrantSeq") },
  };
}

export function allocateEntityId(board: StarSystemBoardState, prefix: string): {
  readonly entityId: EntityId;
  readonly allocators: SequenceAllocators;
} {
  const seq = board.allocators.nextEntitySeq;
  const entityId: EntityId = `${prefix}_${seq}`;
  if (
    Object.hasOwn(board.units, entityId) ||
    Object.hasOwn(board.missionGroups, entityId) ||
    Object.hasOwn(board.operatives, entityId) ||
    Object.hasOwn(board.possessions, entityId) ||
    Object.hasOwn(board.transports, entityId)
  ) {
    throw new Error(`Entity ID collision detected for allocated id "${entityId}".`);
  }
  return {
    entityId,
    allocators: { ...board.allocators, nextEntitySeq: checkedIncrementSafeInt(seq, "nextEntitySeq") },
  };
}

export function appendDomainEvent(
  state: GameState,
  event: {
    readonly kind: string;
    readonly actorRole: Role | null;
    readonly visibility: "public" | Role;
    readonly payload: Readonly<Record<string, unknown>>;
  },
): GameState {
  const board = requireBoard(state);
  const seq = board.allocators.nextEventSeq;
  const domainEvent: DomainEvent = {
    id: `evt_${seq}`,
    seq,
    turn: state.turn,
    phase: board.activeTurnPhase,
    kind: event.kind,
    actorRole: event.actorRole,
    visibility: event.visibility,
    payload: event.payload,
  };
  return {
    ...state,
    board: {
      ...board,
      allocators: { ...board.allocators, nextEventSeq: checkedIncrementSafeInt(seq, "nextEventSeq") },
    },
    events: [...(state.events ?? []), domainEvent],
  };
}

export function makePrompt(
  state: GameState,
  role: Role,
  kind: DecisionKind,
  context: Readonly<Record<string, unknown>>,
): { readonly state: GameState; readonly prompt: DecisionPrompt } {
  const board = requireBoard(state);
  const { promptId, allocators } = allocatePromptId(board);
  return {
    state: {
      ...state,
      board: { ...board, allocators },
    },
    prompt: { promptId, role, kind, context },
  };
}

export function getOnMapUnitsInEnviron(
  board: StarSystemBoardState,
  environId: EnvironId,
  role?: Role,
): UnitState[] {
  return Object.values(board.units)
    .filter(
      (u) =>
        u.status === "on_map" &&
        u.environId === environId &&
        (role === undefined || u.role === role),
    )
    .sort((a, b) => compareOrdinal(a.id, b.id));
}

export function getOnMapUnitsOnPlanet(
  board: StarSystemBoardState,
  planetId: PlanetId,
  role?: Role,
): UnitState[] {
  const planet = board.planets[planetId];
  if (planet === undefined) return [];
  const envSet = new Set(planet.environIds);
  return Object.values(board.units)
    .filter(
      (u) =>
        u.status === "on_map" &&
        u.environId !== null &&
        envSet.has(u.environId) &&
        (role === undefined || u.role === role),
    )
    .sort((a, b) => compareOrdinal(a.id, b.id));
}

export function getOperativesInEnviron(
  board: StarSystemBoardState,
  environId: EnvironId,
  role?: Role,
  lane?: OperativeState["lane"],
): OperativeState[] {
  return Object.values(board.operatives)
    .filter(
      (op) =>
        op.environId === environId &&
        (role === undefined || op.role === role) &&
        (lane === undefined || op.lane === lane),
    )
    .sort((a, b) => compareOrdinal(a.id, b.id));
}

export function evaluatePlanetControl(
  board: StarSystemBoardState,
  planetId: PlanetId,
  config?: RulesetConfig,
): PlanetControlCell {
  const planet: PlanetState | undefined = board.planets[planetId];
  if (planet === undefined) {
    throw new Error(`Unknown planet "${planetId}".`);
  }
  const hegUnits = getOnMapUnitsOnPlanet(board, planetId, "hegemony");
  const insUnits = getOnMapUnitsOnPlanet(board, planetId, "insurgent");
  const presence = classifyMilitaryPresence(hegUnits.length > 0, insUnits.length > 0);
  return lookupPlanetControlCell(planet.controlState, planet.pdbStatus, presence, config);
}

export function getActualController(
  board: StarSystemBoardState,
  planetId: PlanetId,
  config?: RulesetConfig,
): ActualController {
  return evaluatePlanetControl(board, planetId, config).actualController;
}

export function getControlledPlanetIds(
  board: StarSystemBoardState,
  role: Role,
  config?: RulesetConfig,
): PlanetId[] {
  return Object.keys(board.planets)
    .sort(compareOrdinal)
    .filter((pid) => getActualController(board, pid, config) === role);
}

/**
 * Environ-wide mission_stack contagion: if any friendly mission_stack operative
 * in the Environ is detected, ALL friendly mission_stack operatives in that Environ
 * immediately become detected.
 */
export function applyMissionStackContagion(
  board: StarSystemBoardState,
  environId: EnvironId,
  role: Role,
): StarSystemBoardState {
  const missionOps = getOperativesInEnviron(board, environId, role, "mission_stack");
  const anyDetected = missionOps.some((op) => op.detected);
  if (!anyDetected) {
    return board;
  }
  let changed = false;
  const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
  for (const op of missionOps) {
    if (!op.detected) {
      nextOps[op.id] = { ...op, detected: true };
      changed = true;
    }
  }
  return changed ? { ...board, operatives: nextOps } : board;
}

export function getUnitEnvironStrength(
  unit: UnitState,
  campaign: CampaignPack,
): number {
  const tpl = findUnitTemplate(campaign, unit.templateId);
  return tpl?.environCombat ?? 0;
}

export function sumUnitsStrength(
  units: readonly UnitState[],
  campaign: CampaignPack,
): number {
  let total = 0;
  for (const u of units) {
    total += getUnitEnvironStrength(u, campaign);
  }
  return total;
}

/**
 * Exact subset-sum DP maximizing sum(environStrength) <= lossCeiling (never exceeding lossCeiling).
 */
export function computeMaxFeasibleLossRemoval(
  unitStrengths: readonly number[],
  lossCeiling: number,
): number {
  if (lossCeiling <= 0 || unitStrengths.length === 0) {
    return 0;
  }
  const reachable = new Array<boolean>(lossCeiling + 1).fill(false);
  reachable[0] = true;
  for (const str of unitStrengths) {
    if (str <= 0 || str > lossCeiling) {
      continue;
    }
    for (let s = lossCeiling; s >= str; s -= 1) {
      if (reachable[s - str] === true) {
        reachable[s] = true;
      }
    }
  }
  for (let s = lossCeiling; s >= 0; s -= 1) {
    if (reachable[s] === true) {
      return s;
    }
  }
  return 0;
}

export function addRevealGrant(
  state: GameState,
  targetEntityId: EntityId,
  viewerRole: Role,
  expiry: RevealGrantExpiry,
): { readonly state: GameState; readonly grantId: GrantId } {
  const board = requireBoard(state);
  const { grantId, allocators } = allocateGrantId(board);
  const grant: RevealGrant = {
    id: grantId,
    targetEntityId,
    viewerRole,
    expiry,
  };
  const nextUnits = { ...board.units };
  const targetUnit = nextUnits[targetEntityId];
  if (targetUnit !== undefined && !targetUnit.revealed) {
    nextUnits[targetEntityId] = { ...targetUnit, revealed: true };
  }
  return {
    state: {
      ...state,
      board: {
        ...board,
        allocators,
        units: nextUnits,
      },
      revealGrants: [...(state.revealGrants ?? []), grant],
    },
    grantId,
  };
}

export function expireRevealGrants(
  state: GameState,
  campaign: CampaignPack,
  config: RulesetConfig,
  trigger: RevealExpiryTrigger,
): GameState {
  const board = requireBoard(state);
  const existing = state.revealGrants ?? [];
  const keepMobileRevealed = shouldKeepMobileRevealed(config);
  const unitTemplatesById = new Map<UnitTemplateId, UnitTemplateDef>(
    campaign.units.map((tpl) => [tpl.id, resolveEffectiveUnitTemplate(tpl, config.tier)]),
  );
  const remaining = expireCoreRevealGrants(existing, trigger, {
    keepMobileRevealed,
    units: board.units,
    unitTemplatesById,
  });

  const coveredTargets = new Set<EntityId>(remaining.map((g) => g.targetEntityId));
  const nextUnits: Record<UnitId, UnitState> = { ...board.units };
  let unitsChanged = false;

  for (const unit of Object.values(board.units)) {
    if (!unit.revealed || unit.status === "eliminated" || unit.status === "pool" || unit.status === "withheld") {
      continue;
    }
    const tpl = unitTemplatesById.get(unit.templateId);
    if (tpl?.hiddenStrength === true && !coveredTargets.has(unit.id)) {
      if (keepMobileRevealed && tpl.mobile === true) {
        continue;
      }
      nextUnits[unit.id] = { ...unit, revealed: false };
      unitsChanged = true;
    }
  }

  return {
    ...state,
    board: unitsChanged ? { ...board, units: nextUnits } : board,
    revealGrants: remaining,
  };
}

/**
 * Eliminates a military unit and emits an RUL-19 public reveal event if it was concealed.
 */
export function eliminateUnitWithReveal(
  state: GameState,
  campaign: CampaignPack,
  unitId: UnitId,
  reason: string,
): GameState {
  const board = requireBoard(state);
  const unit = board.units[unitId];
  if (unit === undefined || unit.status === "eliminated") {
    return state;
  }
  const tpl = findUnitTemplate(campaign, unit.templateId);
  const wasConcealed = tpl?.hiddenStrength === true && !unit.revealed;
  const nextUnit: UnitState = {
    ...unit,
    status: "eliminated",
    environId: null,
    revealed: true, // RUL-19: eliminated concealed units are permanently revealed
  };
  let nextState: GameState = clearDanglingPrisonerGuards({
    ...state,
    board: {
      ...board,
      units: {
        ...board.units,
        [unitId]: nextUnit,
      },
    },
  });
  nextState = appendDomainEvent(nextState, {
    kind: "unit.eliminated",
    actorRole: unit.role,
    visibility: "public",
    payload: {
      unitId,
      templateId: unit.templateId,
      role: unit.role,
      environId: unit.environId,
      reason,
      revealedOnElimination: wasConcealed,
      environCombat: tpl?.environCombat ?? 0,
    },
  });
  return nextState;
}
