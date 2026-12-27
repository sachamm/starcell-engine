import type { DomainEvent } from "../../core/events.js";
import type { EnvironId, MissionCode, UnitId } from "../../core/ids.js";
import type { GameState } from "../../core/state.js";
import type { RuleContext } from "../contracts.js";
import {
  addRevealGrant,
  appendDomainEvent,
  findEnvironDef,
  findUnitTemplateDef,
  getUnitsInEnviron,
  requireBoard,
} from "../effects/helpers.js";

export const CAMP_ALLOWED_MISSIONS: readonly MissionCode[] = ["C", "D", "F", "I", "S", "T"];

/**
 * Checks whether an Environ's Insurgent Camp is usable this turn
 * (usable starting the turn AFTER placement, SS-MIS-11).
 */
export function isInsurgentCampUsable(state: GameState, environId: EnvironId): boolean {
  const board = requireBoard(state);
  const env = board.environs[environId];
  if (env === undefined || !env.hasInsurgentCamp) return false;
  if (env.campUsableTurn !== null && state.turn < env.campUsableTurn) {
    return false;
  }
  return true;
}

/**
 * Insurgent Camp Sweep (SS-MIS-11):
 * Hegemony may reveal military units in Environs containing an `insurgent_camp`;
 * camp is immediately removed if revealed Hegemony military Strength Points
 * in that Environ `>= environ.size + 3`.
 */
export function resolveCampSweep(
  state: GameState,
  environId: EnvironId,
  revealedUnitIds: readonly UnitId[],
  context: RuleContext,
): { readonly state: GameState; readonly campRemoved: boolean; readonly revealedStrength: number; readonly events: readonly DomainEvent[] } {
  const board = requireBoard(state);
  const env = board.environs[environId];
  const envDef = findEnvironDef(context.campaign, environId);
  if (env === undefined || envDef === undefined || !env.hasInsurgentCamp) {
    return { state, campRemoved: false, revealedStrength: 0, events: [] };
  }

  const hegUnits = getUnitsInEnviron(board, environId, "hegemony");
  const hegUnitMap = new Map(hegUnits.map((u) => [u.id, u]));
  let nextState = state;
  let revealedStrength = 0;

  for (const unitId of revealedUnitIds) {
    const unit = hegUnitMap.get(unitId);
    if (unit === undefined) continue;
    const tmpl = findUnitTemplateDef(context.campaign, unit.templateId);
    revealedStrength += tmpl?.environCombat ?? 0;
    const granted = addRevealGrant(nextState, unit.id, "insurgent", {
      kind: "end_of_turn",
      turn: state.turn,
    });
    nextState = granted.state;
  }

  const threshold = envDef.size + 3;
  const campRemoved = revealedStrength >= threshold;

  if (campRemoved) {
    const curBoard = requireBoard(nextState);
    nextState = {
      ...nextState,
      board: {
        ...curBoard,
        environs: {
          ...curBoard.environs,
          [environId]: {
            ...curBoard.environs[environId]!,
            hasInsurgentCamp: false,
            campUsableTurn: null,
          },
        },
      },
    };
  }

  const ev = appendDomainEvent(nextState, "camp.sweep_resolved", "hegemony", "public", {
    environId,
    revealedStrength,
    threshold,
    campRemoved,
  });
  return { state: ev.state, campRemoved, revealedStrength, events: [ev.event] };
}
