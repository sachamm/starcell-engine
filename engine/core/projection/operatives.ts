import type { UnitTemplateDef } from "../campaign.js";
import { compareOrdinal } from "../canonical.js";
import type { RevealGrant } from "../events.js";
import type { EnvironId, OperativeId, PossessionId, Role, UnitTemplateId } from "../ids.js";
import type { StarSystemBoardState } from "../state.js";
import { isUnitVisibleToViewer } from "./military.js";
import type { ObservedOperative } from "./types.js";

export interface OperativeProjectionOptions {
  readonly possessionCountsVisible?: boolean;
  readonly unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>;
  readonly keepMobileRevealed?: boolean;
  readonly currentTurn?: number;
  readonly revealGrants?: readonly RevealGrant[];
}

/**
 * Projects on-map operatives in `environId` for `viewerRole`.
 * - Own operatives include sorted `ownedPossessionIds` and `possessionCount`.
 * - Opponent operatives NEVER expose `ownedPossessionIds` (`null`); `possessionCount` is exposed
 *   iff `possessionCountsVisible === true` (default `false` -> `null`).
 * - Prisoner `guardedById` references to concealed enemy military units are redacted to `null`
 *   so a viewer never learns a concealed enemy unit ID through prisoner custody.
 */
export function projectEnvironOperatives(
  board: StarSystemBoardState,
  environId: EnvironId,
  viewerRole: Role,
  options: OperativeProjectionOptions = {},
): ObservedOperative[] {
  const countsVisible = options.possessionCountsVisible === true;

  // Build sorted possession index by owner operative ID.
  const possessionsByOwner = new Map<OperativeId, PossessionId[]>();
  for (const possession of Object.values(board.possessions)) {
    if (possession.zone === "owned" && possession.ownerOperativeId !== null) {
      const list = possessionsByOwner.get(possession.ownerOperativeId);
      if (list === undefined) {
        possessionsByOwner.set(possession.ownerOperativeId, [possession.id]);
      } else {
        list.push(possession.id);
      }
    }
  }
  for (const list of possessionsByOwner.values()) {
    list.sort(compareOrdinal);
  }

  const operatives = Object.values(board.operatives)
    .filter(
      (op) =>
        op.environId === environId &&
        op.lane !== "eliminated" &&
        op.lane !== "reserve" &&
        op.lane !== "in_transit",
    )
    .sort((a, b) => compareOrdinal(a.id, b.id));

  const militaryOpts = {
    ...(options.unitTemplatesById !== undefined
      ? { unitTemplatesById: options.unitTemplatesById }
      : {}),
    ...(options.keepMobileRevealed !== undefined
      ? { keepMobileRevealed: options.keepMobileRevealed }
      : {}),
    ...(options.currentTurn !== undefined ? { currentTurn: options.currentTurn } : {}),
    ...(options.revealGrants !== undefined ? { revealGrants: options.revealGrants } : {}),
  };

  return operatives.map((op) => {
    const owned = possessionsByOwner.get(op.id) ?? [];
    const isOwn = op.role === viewerRole;

    let guardedById = op.guardedById;
    if (guardedById !== null) {
      const guardUnit = board.units[guardedById];
      if (guardUnit !== undefined) {
        const template = options.unitTemplatesById?.get(guardUnit.templateId);
        if (!isUnitVisibleToViewer(guardUnit, viewerRole, template, militaryOpts)) {
          guardedById = null;
        }
      }
    }

    return {
      id: op.id,
      role: op.role,
      environId: op.environId,
      lane: op.lane,
      wounds: op.wounds,
      detected: op.detected,
      actedThisTurn: op.actedThisTurn,
      disabledThisPhase: op.disabledThisPhase,
      ...(isOwn ? {
        statModifiers: op.activeModifiers.map(({ stat, delta, combatSide, combatModeFilter, sourceId,
          duration, expiresAtTurn, expiresAtPhase }) => ({
          stat, delta,
          ownedPossessionId: owned.includes(sourceId) ? sourceId : null,
          ...(duration && duration !== "passive" ? { duration } : {}),
          ...(expiresAtTurn !== undefined ? { expiresAtTurn } : {}),
          ...(expiresAtPhase !== undefined ? { expiresAtPhase } : {}),
          ...(combatSide !== undefined ? { combatSide } : {}),
          ...(combatModeFilter !== undefined ? { combatModeFilter } : {}),
        })),
      } : {}),
      ownedPossessionIds: isOwn ? [...owned] : null,
      possessionCount: isOwn ? owned.length : countsVisible ? owned.length : null,
      transportId: op.transportId,
      ...(op.transportId && board.transports[op.transportId]?.damaged && { transportDamaged: true }),
      guardedById,
    };
  });
}
