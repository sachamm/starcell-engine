import { resolveCharacterDef } from "../../core/character-resolve.js";
import type { DetectionFrame, ProvinceTransitInterruptFrame } from "../../core/frames.js";
import type { PlanetId, Role, UnitId } from "../../core/ids.js";
import { getEffectiveOperativeStat } from "../../core/operative-stats.js";
import { rollDieRouted } from "../../core/rng-adapter.js";
import type { GameState } from "../../core/state.js";
import { evaluateOperativeTraits, type TraitParticipant } from "../../core/trait-resolve.js";
import type { FrameHandler, HandlerServices } from "../contracts.js";
import { activateDetectionLeg, applyDetectionOutcome, detectionModifiers } from "../movement/detection.js";
import { isDetectionOptional } from "../policies/index.js";
import {
  appendDomainEvent, computeMaxFeasibleLossRemoval, eliminateUnitWithReveal, findCharacterDef,
  findTransportDef, findUnitTemplate, getActualController, makePrompt, opponentOf, requireBoard,
} from "../politics/state-helpers.js";
import {
  differentialToOperativeColumnIndex, lookupBreakOffThresholds, lookupOperativeCrtCell, OPERATIVE_CRT_COLUMNS,
} from "../tables/operative-crt.js";
import { buildRakingFireProfile, resolveLostHosts, resolveRakingFireRoll } from "./space-combat.js";
import { pruneDanglingRevealGrants } from "../effects/helpers.js";
import { returnToProvincePool } from "./economy.js";
import type { ProvinceBoard, ProvinceEconomyState } from "./types.js";
import { computeTransportEvasion, evasionToColumnIndex, type DetectionOutcomeCode } from "../queries/tables/detection.js";
import { buildOrbitalDetectionProfile, resolveOrbitalDetectionRoll } from "../queries/orbital-detection.js";
export * from "../queries/orbital-detection.js";

export type ProvinceFlightFrame = ProvinceTransitInterruptFrame &
  Omit<DetectionFrame, "kind" | "baseLevel" | "outcome"> & {
    readonly moverRole?: Role;
    readonly operativeIds?: readonly string[];
    readonly covertCourier?: boolean;
    readonly courierEvasion?: number;
    readonly attemptBreakOff?: boolean;
    readonly pendingAttack?: { readonly strength: number; readonly outcome: DetectionOutcomeCode };
  };

export interface ProvinceRakingFrame extends ProvinceTransitInterruptFrame {
  readonly role: Role;
  readonly planetId: PlanetId;
  readonly targetUnitIds: readonly UnitId[];
  readonly leg?: "departure" | "arrival";
  readonly origin?: { readonly environId?: string };
  readonly destination?: { readonly environId?: string };
  readonly lossCeiling?: number;
}

type Transit = ProvinceFlightFrame | ProvinceRakingFrame;
type Handler = FrameHandler<"province_transit_interrupt">;
const detectionDie = (state: GameState) =>
  rollDieRouted(state.rng, 6, { legacyStream: "dice", v3Domain: "detection" });

function finish(state: GameState, frame: Transit, payload: Record<string, unknown>, cancelled = false): ReturnType<Handler> {
  return { state, step: { kind: "complete", result: {
    kind: frame.kind, frameId: frame.frameId, status: cancelled ? "cancelled" : "completed", payload,
  } } };
}

function prompt(state: GameState, frame: Transit, role: Role,
  kind: "base.detect" | "space.fleetDetachAttack" | "space.rakeFire" | "space.allocateLosses",
  context: Record<string, unknown>): ReturnType<Handler> {
  const next = makePrompt(state, role, kind, { planetId: frame.planetId, ...context });
  return { state: next.state, step: { kind: "await", frame, decision: { mode: "single", prompt: next.prompt } } };
}

function strengthOf(services: HandlerServices, templateId: string) {
  const def = findUnitTemplate(services.context.campaign, templateId);
  const effective = { ...def, ...def?.provinceOverrides };
  return effective.unitClass === "specialist_ambush" ? 0 : effective.spaceCombat ?? 0;
}

function eliminateRakingUnit(
  state: GameState,
  campaign: HandlerServices["context"]["campaign"],
  unitId: UnitId,
  reason: string,
): GameState {
  const preBoard = requireBoard(state);
  const preUnit = preBoard.units[unitId];
  if (preUnit === undefined || preUnit.status === "eliminated") {
    return state;
  }
  const nextState = eliminateUnitWithReveal(state, campaign, unitId, reason);
  const postBoard = requireBoard(nextState);
  const economy = postBoard.province?.economy as Partial<ProvinceEconomyState> | undefined;
  const rawPool = economy?.poolRemainingByTemplate ?? economy?.unitPoolRemaining;
  if (postBoard.province === undefined || economy === undefined || rawPool === undefined) {
    return nextState;
  }
  const normalizedBoard = {
    ...postBoard,
    units: { ...postBoard.units, [unitId]: preUnit },
    province: {
      ...postBoard.province,
      economy: {
        ...economy,
        poolRemainingByTemplate: rawPool,
      },
    },
  } as ProvinceBoard;
  return pruneDanglingRevealGrants({
    ...nextState,
    board: returnToProvincePool(normalizedBoard, unitId, campaign),
  });
}

function raking(state: GameState, frame: ProvinceRakingFrame, services: HandlerServices,
  input: Parameters<Handler>[3]): ReturnType<Handler> {
  const board = requireBoard(state);
  const planet = board.planets[frame.planetId]!;
  const enemy = opponentOf(frame.role);
  const { config } = services.context.ruleset;
  const targets = new Map<UnitId, number>();
  for (const id of frame.targetUnitIds) {
    const unit = board.units[id];
    if (!unit || unit.role !== frame.role || (unit.status !== "in_transit" && unit.status !== "in_orbit" &&
        unit.status !== "on_map")) continue;
    const strength = strengthOf(services, unit.templateId);
    if (strength > 0) targets.set(id, strength);
  }
  const eligibleUnitIds = [...targets.keys()];
  let lossCeiling = frame.lossCeiling;
  if (lossCeiling === undefined) {
    if (!targets.size || planet.pdbStatus !== "up" || planet.pdbLevel === 0 ||
        getActualController(board, frame.planetId, config) !== enemy) return finish(state, frame, { skipped: true });
    if (input.kind === "enter") return prompt(state, frame, enemy, "space.rakeFire", { eligibleUnitIds });
    if (input.kind !== "action" || input.role !== enemy || input.action.kind !== "space.rakeFire")
      return finish(state, frame, { reason: "invalid_rake" }, true);
    if (input.action.payload["fire"] === false) return finish(state, frame, { declined: true });
    const profile = buildRakingFireProfile(planet.pdbLevel, [...targets.values()].reduce((a, b) => a + b, 0));
    const roll = rollDieRouted(state.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
    state = { ...state, rng: roll.next };
    lossCeiling = resolveRakingFireRoll(profile, roll.value, config.tableOverrides).targetLossBudget;
  }
  const maxFeasibleRemoval = computeMaxFeasibleLossRemoval([...targets.values()], lossCeiling);
  const battleId = frame.frameId;
  if (!maxFeasibleRemoval) return finish(state, frame, { lossCeiling, selectedUnitIds: [] });
  if (frame.lossCeiling === undefined || input.kind === "enter")
    return prompt(state, { ...frame, lossCeiling }, frame.role, "space.allocateLosses",
      { battleId, eligibleUnitIds, lossCeiling, maxFeasibleRemoval });
  const ids = input.kind === "action" && input.role === frame.role && input.action.kind === "space.allocateLosses"
    ? input.action.payload["selectedUnitIds"] : null;
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length ||
      ids.some(id => !targets.has(id)) || ids.reduce((n, id) => n + targets.get(id)!, 0) !== maxFeasibleRemoval)
    return finish(state, frame, { reason: "invalid_losses" }, true);
  for (const id of eligibleUnitIds) {
    if (!ids.includes(id)) continue;
    const curBoard = requireBoard(state);
    const loadedCargoIds = Object.values(curBoard.units)
      .filter((u) => u.status === "loaded_cargo" && u.carrierUnitId === id)
      .map((u) => u.id);
    state = eliminateRakingUnit(state, services.context.campaign, id, "raking_fire");
    for (const cargoId of loadedCargoIds) {
      state = eliminateRakingUnit(state, services.context.campaign, cargoId, "raking_fire_cargo");
    }
    const postBoard = requireBoard(state);
    if (postBoard.province?.cargoByCarrier && Object.hasOwn(postBoard.province.cargoByCarrier, id)) {
      const nextCargo = { ...postBoard.province.cargoByCarrier };
      delete nextCargo[id];
      state = {
        ...state,
        board: {
          ...postBoard,
          province: { ...postBoard.province, cargoByCarrier: nextCargo },
        },
      };
    }
  }
  const dead = new Set<UnitId>(ids);
  const host = eligibleUnitIds.filter(id => !dead.has(id)).sort((a, b) =>
    (board.units[a]!.creationOrdinal ?? Infinity) - (board.units[b]!.creationOrdinal ?? Infinity))[0] ?? null;
  const resolved = resolveLostHosts(requireBoard(state), dead, () => host);
  const operatives = { ...resolved.operatives };
  const endpoint = frame.leg === "arrival" ? frame.destination : frame.origin;
  for (const id of frame.frozenEscortedPrisonerIds ?? []) {
    const prisoner = board.operatives[id];
    if (!prisoner || (prisoner.lane !== "prisoner" && prisoner.lane !== "in_transit")) continue;
    if (!host) {
      operatives[id] = { ...prisoner, lane: "mission_stack", guardedById: null, currentMilitaryUnitId: null,
        planetId: null, driftSystemId: null, orbitalStackKind: null, transportId: null,
        environId: endpoint?.environId ?? prisoner.environId ?? planet.environIds[0]! };
    } else if (prisoner.guardedById && dead.has(prisoner.guardedById)) {
      operatives[id] = { ...operatives[id]!, guardedById: host };
    }
  }
  state = { ...state, board: { ...resolved, operatives } };
  return finish(state, frame, { lossCeiling, selectedUnitIds: ids, survivorsContinueMovement: host !== null });
}

/** The frame freezes the attack after detection so resuming cannot consume another leg or item. */
export const handleProvinceTransitInterruptFrame: Handler = (state, raw, services, input) => {
  const crossing = raw as Transit;
  const frame = "targetUnitIds" in crossing ? crossing : {
    ...crossing,
    role: crossing.role ?? crossing.moverRole,
    survivorIds: crossing.survivorIds ?? crossing.operativeIds ?? [],
    accumulatedDamage: crossing.accumulatedDamage ?? 0,
  };
  const board = requireBoard(state);
  const planet = board.planets[frame.planetId];
  if (!board.province || !planet) return finish(state, frame, { reason: "missing_crossing" }, true);
  if ("targetUnitIds" in frame) return raking(state, frame, services, input);
  const { campaign, ruleset: { config } } = services.context;
  const transport = board.transports[frame.transportId];
  const ship = findTransportDef(campaign, frame.transportId);
  const pilot = board.operatives[frame.pilotId];
  const nav = findCharacterDef(campaign, pilot?.characterDefId ?? frame.pilotId)?.navigation ?? 0;
  if (!transport || !ship || !pilot || nav < 1 || pilot.role !== frame.role)
    return finish(state, frame, { reason: "invalid_flight" }, true);
  const enemy = opponentOf(frame.role);
  const crew = [...new Set([frame.pilotId, ...frame.survivorIds])];
  let damage = Math.max(frame.accumulatedDamage, Number(transport.damaged));
  let outcome: DetectionOutcomeCode = frame.pendingAttack?.outcome ?? "U";
  const apply = () => {
    if (outcome === "Dd" && ++damage >= 2) outcome = "E";
    if (!frame.covertCourier) {
      const survivorIds = outcome === "E" ? [...crew, ...frame.frozenEscortedPrisonerIds ?? []] : crew;
      state = applyDetectionOutcome(state, { transportId: frame.transportId, survivorIds }, outcome).nextState;
    }
  };
  const complete = (extra: Record<string, unknown>) => finish(state, frame, {
    outcome, accumulatedDamage: damage, survivorIds: outcome === "E" ? [] : crew, ...extra,
  });
  let attack = frame.pendingAttack;
  if (!attack) {
    const orbitalUnits = Object.values(board.units)
      .filter(u => u.role === enemy && u.status === "in_orbit" && u.planetId === frame.planetId)
      .map(u => ({ unitId: u.id, spaceCombat: strengthOf(services, u.templateId),
        isIntercepting: u.orbitalStackKind === "interception" }));
    const hostile = getActualController(board, frame.planetId, config) === enemy;
    const mods = detectionModifiers(state, frame, services);
    const ignoreNavCap = ship.ignorePilotNavCap || mods.ignorePilotNavCap;
    const baseEvasion = computeTransportEvasion(ship.maneuver, nav, ignoreNavCap);
    let effectiveEvasion = baseEvasion;
    if (frame.covertCourier && typeof frame.courierEvasion === "number") {
      effectiveEvasion = frame.courierEvasion;
    } else {
      const participants: TraitParticipant[] = [];
      for (const id of crew) {
        const op = board.operatives[id];
        if (!op || op.disabledThisPhase) continue;
        const def = resolveCharacterDef(campaign, op);
        if (!def) continue;
        participants.push({
          id: op.id,
          traits: def.traits ?? [],
          activeModifiers: op.activeModifiers,
          baseStat: baseEvasion,
        });
      }
      const actualController = getActualController(board, frame.planetId, config);
      let evasionTraitDelta = 0;
      for (const trigger of ["passive", "on_detection_check"] as const) {
        evasionTraitDelta += evaluateOperativeTraits({
          tier: "province",
          trigger,
          stat: "evasion",
          role: frame.role,
          location: { kind: "orbit", planetId: frame.planetId },
          controlState: planet.controlState,
          actualController,
          loyalty: planet.loyalty,
          pdbStatus: planet.pdbStatus,
          pdbLevel: planet.pdbLevel,
          participants,
        }).delta;
      }
      effectiveEvasion = getEffectiveOperativeStat(pilot, baseEvasion + evasionTraitDelta, "evasion");
    }
    const evasionColumnShift = evasionToColumnIndex(effectiveEvasion) - evasionToColumnIndex(baseEvasion);
    const profile = buildOrbitalDetectionProfile({
      maneuver: ship.maneuver, pilotNavigation: nav, ignorePilotNavCap: ignoreNavCap,
      pdbLevel: hostile || planet.pdbStatus === "down" ? planet.pdbLevel : null,
      pdbStatus: hostile ? planet.pdbStatus : "absent",
      alreadyDetected: crew.some(id => board.operatives[id]?.detected), orbitalUnits,
      scannerPdbShift: mods.effectivePdbDelta, scannerMode: config.corrections.scannerVsLevel0Mode,
      extraColumnShift: mods.extraColumnShift + evasionColumnShift,
    });
    const optional = !frame.covertCourier && isDetectionOptional(config);
    if (!profile.skipped && optional && input.kind === "enter")
      return prompt(state, frame, enemy, "base.detect", { leg: frame.leg, transportId: frame.transportId,
        pilotId: frame.pilotId, finalColumnKey: profile.finalColumnKey });
    if (input.kind !== "enter" && !(optional && input.kind === "action" &&
        input.action.kind === "base.detect" && input.role === enemy))
      return finish(state, frame, { reason: "invalid_detection" }, true);
    const declined = input.kind === "action" &&
      (input.action.payload["attempt"] === false || input.action.payload["conduct"] === false);
    if (profile.skipped || declined) {
      if (frame.leg === "departure") apply();
      return complete({ skipped: profile.skipped, declined, specialAttack: false });
    }
    if (!frame.covertCourier) state = activateDetectionLeg(state, frame, services);
    const roll = detectionDie(state);
    state = { ...state, rng: roll.next };
    const result = resolveOrbitalDetectionRoll(profile, roll.value, config.tableOverrides);
    outcome = result.outcome;
    apply();
    const specialAttack = result.specialAttack && outcome !== "E";
    if (!frame.covertCourier) state = appendDomainEvent(state, {
      kind: "detection.resolved", actorRole: enemy, visibility: "public",
      payload: { planetId: frame.planetId, leg: frame.leg, transportId: frame.transportId,
        die: roll.value, outcome, specialAttack, accumulatedDamage: damage },
    });
    if (!specialAttack) return complete({ specialAttack });
    attack = { strength: Math.max(...orbitalUnits.filter(u => !u.isIntercepting).map(u => u.spaceCombat)), outcome };
    if (!frame.covertCourier) return prompt(state, { ...frame, pendingAttack: attack, accumulatedDamage: damage },
      frame.role, "space.fleetDetachAttack", { transportId: frame.transportId });
  }
  if (!frame.covertCourier && (input.kind !== "action" || input.role !== frame.role ||
      input.action.kind !== "space.fleetDetachAttack"))
    return finish(state, frame, { reason: "invalid_detachment" }, true);
  const withdraw = frame.covertCourier ? frame.attemptBreakOff : input.kind === "action" &&
    input.action.payload["withdrawRequested"] === true;
  const shields = (ship.shields ?? 0) + (config.variantFlags.shipOffenseInDefensiveEncounters &&
    damage === 0 ? ship.offense ?? 0 : 0);
  let column = differentialToOperativeColumnIndex(attack.strength - shields);
  if (withdraw) {
    const roll = detectionDie(state);
    state = { ...state, rng: roll.next };
    if (roll.value <= lookupBreakOffThresholds(column, config.tableOverrides).active)
      return complete({ specialAttack: true, withdrew: true, fleetLosses: 0, wounds: 0 });
    column = Math.min(column + 1, OPERATIVE_CRT_COLUMNS.length - 1);
  }
  const roll = detectionDie(state);
  state = { ...state, rng: roll.next };
  const wounds = lookupOperativeCrtCell(column, roll.value, config.tableOverrides).defenderWounds;
  if (wounds > 0) {
    outcome = wounds >= 2 ? "E" : "Dd";
    apply();
  }
  return complete({ specialAttack: true, withdrew: false, fleetLosses: 0, wounds, column, roundsResolved: 1 });
};
