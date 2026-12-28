import { compareOrdinal } from "../canonical.js";
import type { EnvironId, OperativeId, PossessionId, Role } from "../ids.js";
import type { StarSystemBoardState } from "../state.js";
import type { ObservedOperative } from "./types.js";

export interface OperativeProjectionOptions {
  readonly possessionCountsVisible?: boolean;
}

/**
 * Projects on-map operatives in `environId` for `viewerRole`.
 * - Own operatives include sorted `ownedPossessionIds` and `possessionCount`.
 * - Opponent operatives NEVER expose `ownedPossessionIds` (`null`); `possessionCount` is exposed
 *   iff `possessionCountsVisible === true` (default `false` -> `null`).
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

  return operatives.map((op) => {
    const owned = possessionsByOwner.get(op.id) ?? [];
    const isOwn = op.role === viewerRole;

    return {
      id: op.id,
      role: op.role,
      environId: op.environId,
      lane: op.lane,
      wounds: op.wounds,
      detected: op.detected,
      actedThisTurn: op.actedThisTurn,
      disabledThisPhase: op.disabledThisPhase,
      ownedPossessionIds: isOwn ? [...owned] : null,
      possessionCount: isOwn ? owned.length : countsVisible ? owned.length : null,
      transportId: op.transportId,
      ...(op.transportId && board.transports[op.transportId]?.damaged && { transportDamaged: true }),
      guardedById: op.guardedById,
    };
  });
}
