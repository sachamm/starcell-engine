import type { RuleTableMap } from "../../core/config.js";
import type { DetectionFrame, ProvinceTransitInterruptFrame } from "../../core/frames.js";
import type { PlanetId, Role, UnitId } from "../../core/ids.js";
import { rollDieRouted } from "../../core/rng-adapter.js";
import type { GameState } from "../../core/state.js";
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
import { buildRakingFireProfile, resolveRakingFireRoll } from "./space-combat.js";
import { returnToProvincePool } from "./economy.js";
import type { ProvinceBoard, ProvinceEconomyState } from "./types.js";
import type { PdbLevel, PdbStatus } from "../../core/ids.js";
import {
  orbitalDetectionModifiers,
  type ScannerMode,
  computeTransportEvasion,
  DETECTION_COLUMNS,
  type DetectionCell,
  type DetectionColumnKey,
  type DetectionOutcomeCode,
  evasionToColumnIndex,
  lookupDetectionCell,
} from "../queries/tables/detection.js";

export interface OrbitalUnitContribution {
  readonly unitClass?: string;
  readonly status?: string;
  readonly unitId: string;
  readonly spaceCombat: number;
  readonly isIntercepting: boolean;
}

export interface OrbitalDetectionInput {
  readonly maneuver: number;
  readonly pilotNavigation: number;
  readonly ignorePilotNavCap?: boolean;
  readonly pdbLevel: PdbLevel | null;
  readonly pdbStatus: PdbStatus | "absent";
  readonly alreadyDetected: boolean;
  /** Scanner `-1` PDB shift (e.g., `-1` when sensor scanner is active). */
  readonly scannerMode?: ScannerMode;
  readonly scannerPdbShift?: number;
  readonly orbitalUnits: readonly OrbitalUnitContribution[];
  readonly extraColumnShift?: number;
}

export type OrbitalDetectionPosture =
  | "pdb_level_1_or_2_up"
  | "pdb_level_0_up"
  | "pdb_down_or_absent"
  | "doubly_suppressed";

export interface OrbitalDetectionProfile {
  readonly posture: OrbitalDetectionPosture;
  readonly skipped: boolean;
  readonly skipReason: string | null;
  readonly consumesRng: boolean;
  readonly eligibleOrbitalStrength: number;
  readonly excludedInterceptorStrength: number;
  readonly orbitalShiftLeft: number;
  readonly level0Downgrade: boolean;
  readonly baseEvasion: number;
  readonly baseColumnIndex: number;
  readonly finalColumnIndex: number;
  readonly finalColumnKey: DetectionColumnKey;
  readonly shifts: readonly { readonly label: string; readonly delta: number }[];
}

export interface OrbitalDetectionResolution {
  readonly profile: OrbitalDetectionProfile;
  readonly rawCell: DetectionCell | null;
  readonly outcome: DetectionOutcomeCode;
  readonly specialAttack: boolean;
}

/**
 * Computes eligible orbital detection strength, strictly excluding intercepting units
 * (RULES_SPEC_T2 §2.2 & ERR-05).
 */
export function computeEligibleOrbitalDetectionStrength(
  orbitalUnits: readonly OrbitalUnitContribution[],
): {
  readonly eligibleStrength: number;
  readonly excludedInterceptorStrength: number;
} {
  let eligibleStrength = 0;
  let excludedInterceptorStrength = 0;
  for (const unit of orbitalUnits) {
    if (unit.spaceCombat <= 0 || unit.unitClass === "specialist_ambush" || unit.status === "loaded_cargo") continue;
    if (unit.isIntercepting) {
      excludedInterceptorStrength += unit.spaceCombat;
    } else {
      eligibleStrength += unit.spaceCombat;
    }
  }
  return Object.freeze({ eligibleStrength, excludedInterceptorStrength });
}

/**
 * Exact Orbital Detection Posture & Strength Rules (RULES_SPEC_T2 §2.2 / ERR-05):
 *
 * 1. Operational Level 1-2 PDB (`up`):
 *    - Retains exceptional `Dd` / `E` outcomes.
 *    - Level 2 grants `-2` column shift; scanner `-1` drops Level 2 -> Level 1, Level 1 -> Level 0 `up`.
 * 2. Operational Level 0 PDB (`up`):
 *    - Downgrades `Dd`/`E` to `D`.
 *    - `+1` leftward shift (`-1` col index) per complete `3` eligible orbital strength (`2 -> 3` first shift).
 *    - Scanner `-1` turns Level 0 `up` into effectively `down` (`5` needed).
 * 3. `down` or absent PDB:
 *    - Requires `5` eligible orbital strength for equivalent Level 0 detection (`Dd`/`E` -> `D`).
 *    - `+1` leftward shift per additional complete `3` eligible orbital strength (`5/8/11`; `7` = `+0` shift).
 *    - Scanner `-1` on Level 0 `down` (or `down`/absent) turns it into **doubly suppressed**.
 * 4. Doubly Suppressed (Level 0 `down` + scanner `-1`):
 *    - Requires `10` eligible orbital strength for equivalent Level 0 detection (`Dd`/`E` -> `D`).
 *    - `+1` leftward shift per additional complete `3` eligible orbital strength (`10/13/16`; `12 -> 13` first shift).
 * 5. Intercepting orbital units are strictly excluded from orbital detection strength.
 */
export function buildOrbitalDetectionProfile(
  input: OrbitalDetectionInput,
): OrbitalDetectionProfile {
  const baseEvasion = computeTransportEvasion(
    input.maneuver,
    input.pilotNavigation,
    input.ignorePilotNavCap ?? false,
  );
  const baseColumnIndex = evasionToColumnIndex(baseEvasion);
  const { eligibleStrength, excludedInterceptorStrength } =
    computeEligibleOrbitalDetectionStrength(input.orbitalUnits);

  const mods = orbitalDetectionModifiers(input.pdbLevel ?? 0, input.pdbStatus === "up" && input.pdbLevel !== null,
    (input.scannerPdbShift ?? 0) < 0, input.scannerMode ?? "faq_down", eligibleStrength);
  const posture: OrbitalDetectionPosture = mods.minimumStrength === 10 ? "doubly_suppressed" :
    mods.minimumStrength === 5 ? "pdb_down_or_absent" : mods.effectiveLevel === 0 ? "pdb_level_0_up" : "pdb_level_1_or_2_up";
  const level0Downgrade = mods.effectiveLevel === 0;
  const orbitalShiftLeft = Math.floor(Math.max(0, eligibleStrength - mods.minimumStrength) / 3);
  if (!mods.eligible) return {
    posture, skipped: true, skipReason: "Insufficient orbital strength for threshold " + mods.minimumStrength,
    consumesRng: false, eligibleOrbitalStrength: eligibleStrength, excludedInterceptorStrength, orbitalShiftLeft,
    level0Downgrade, baseEvasion, baseColumnIndex, finalColumnIndex: baseColumnIndex,
    finalColumnKey: DETECTION_COLUMNS[baseColumnIndex]!, shifts: [],
  };
  const shifts = [{ label: "Orbital strength and scanner posture", delta: mods.shift }];
  let totalShift = mods.shift;
  if (input.alreadyDetected) {
    totalShift -= 1;
    shifts.push({ label: "Already detected", delta: -1 });
  }
  if (input.extraColumnShift !== undefined && input.extraColumnShift !== 0) {
    totalShift += input.extraColumnShift;
    shifts.push({ label: "Extra column shift", delta: input.extraColumnShift });
  }

  const finalColumnIndex = Math.max(
    0,
    Math.min(DETECTION_COLUMNS.length - 1, baseColumnIndex + totalShift),
  );

  return Object.freeze({
    posture,
    skipped: false,
    skipReason: null,
    consumesRng: true,
    eligibleOrbitalStrength: eligibleStrength,
    excludedInterceptorStrength,
    orbitalShiftLeft,
    level0Downgrade,
    baseEvasion,
    baseColumnIndex,
    finalColumnIndex,
    finalColumnKey: DETECTION_COLUMNS[finalColumnIndex]!,
    shifts: Object.freeze(shifts),
  });
}

export function resolveOrbitalDetectionRoll(
  profile: OrbitalDetectionProfile,
  die: number,
  tableOverrides?: Partial<RuleTableMap>,
): OrbitalDetectionResolution {
  if (profile.skipped) {
    return Object.freeze({
      profile,
      rawCell: null,
      outcome: "U",
      specialAttack: false,
    });
  }
  const rawCell = lookupDetectionCell(profile.finalColumnIndex, die, tableOverrides);
  let outcome = rawCell.outcome;
  if (profile.level0Downgrade && (outcome === "Dd" || outcome === "E")) {
    outcome = "D";
  }
  return Object.freeze({
    profile,
    rawCell,
    outcome,
    specialAttack: rawCell.specialAttack && profile.eligibleOrbitalStrength >= 1 && outcome !== "E",
  });
}

export type ProvinceFlightFrame = ProvinceTransitInterruptFrame &
  Omit<DetectionFrame, "kind" | "baseLevel" | "outcome"> & {
    readonly covertCourier?: boolean;
    readonly attemptBreakOff?: boolean;
    readonly pendingAttack?: { readonly strength: number; readonly outcome: DetectionOutcomeCode };
  };

export interface ProvinceRakingFrame extends ProvinceTransitInterruptFrame {
  readonly role: Role;
  readonly planetId: PlanetId;
  readonly targetUnitIds: readonly UnitId[];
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
  return {
    ...nextState,
    board: returnToProvincePool(normalizedBoard, unitId, campaign),
  };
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
  return finish(state, frame, { lossCeiling, selectedUnitIds: ids, survivorsContinueMovement: true });
}

/** The frame freezes the attack after detection so resuming cannot consume another leg or item. */
export const handleProvinceTransitInterruptFrame: Handler = (state, raw, services, input) => {
  const frame = raw as Transit;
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
    const profile = buildOrbitalDetectionProfile({
      maneuver: ship.maneuver, pilotNavigation: nav, ignorePilotNavCap: ship.ignorePilotNavCap || mods.ignorePilotNavCap,
      pdbLevel: hostile || planet.pdbStatus === "down" ? planet.pdbLevel : null,
      pdbStatus: hostile ? planet.pdbStatus : "absent",
      alreadyDetected: crew.some(id => board.operatives[id]?.detected), orbitalUnits,
      scannerPdbShift: mods.effectivePdbDelta, scannerMode: config.corrections.scannerVsLevel0Mode,
      extraColumnShift: mods.extraColumnShift,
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
