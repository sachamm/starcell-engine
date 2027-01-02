import type { UnitTemplateDef } from "../campaign.js";
import { compareOrdinal } from "../canonical.js";
import type { RevealGrant } from "../events.js";
import type { EnvironId, OperativeId, PossessionId, Role, UnitTemplateId } from "../ids.js";
import type { StarSystemBoardState } from "../state.js";
import { isUnitVisibleToViewer, type AliasFn } from "./military.js";
import type { ObservedOperative } from "./types.js";

export interface OperativeProjectionOptions {
  readonly aliasFn?: AliasFn;
  readonly operativeIds?: ReadonlySet<OperativeId>;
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
  const province = board.province !== undefined;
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
  if (!province) for (const list of possessionsByOwner.values()) {
    list.sort(compareOrdinal);
  }

  const operatives = Object.values(board.operatives)
    .filter(
      (op) =>
        (options.operativeIds?.has(op.id) ?? (op.environId === environId)) &&
        op.lane !== "eliminated" &&
        op.lane !== "reserve" &&
        op.lane !== "in_transit",
    )
    .sort(province ? (a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0)
      : (a, b) => compareOrdinal(a.id, b.id));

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

    const transport = op.transportId === null ? undefined : board.transports[op.transportId];
    const usage = province && isOwn ? owned.flatMap(id => {
      const counts = board.possessions[id]?.usedThisPhaseCount;
      return counts && Object.keys(counts).length ? [[id, { ...counts }] as const] : [];
    }) : [];
    return {
      id: options.aliasFn?.(op.id, "operative") ?? op.id,
      ...(province && {
        ...(op.characterDefId !== undefined && { characterDefId: op.characterDefId }),
        ...(op.isSubstitute !== undefined && { isSubstitute: op.isSubstitute }),
        ...(transport?.pendingNonRepairableReturnAtCheckpoint !== undefined && {
          transportPendingNonRepairableReturnAtCheckpoint: transport.pendingNonRepairableReturnAtCheckpoint,
        }),
        ...(usage.length > 0 && { possessionModeUsesThisPhase: Object.fromEntries(usage) }),
      }),
      role: op.role,
      environId: op.environId,
      lane: op.lane,
      wounds: op.wounds,
      detected: op.detected,
      actedThisTurn: op.actedThisTurn,
      disabledThisPhase: op.disabledThisPhase,
      ...(isOwn ? {
        statModifiers: op.activeModifiers.map(({ stat, delta, combatSide, combatModeFilter, sourceId,
          missionCodeFilter, searcherKinds, includeBoostableTraits, appliesTo,
          duration, expiresAtTurn, expiresAtPhase }) => ({
          stat, delta,
          ...(province && {
            ...(missionCodeFilter && { missionCodeFilter: [...missionCodeFilter] }),
            ...(searcherKinds && { searcherKinds: [...searcherKinds] }),
            ...(includeBoostableTraits !== undefined && { includeBoostableTraits }),
            ...(appliesTo !== undefined && { appliesTo }),
          }),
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
      transportId: op.transportId === null ? null : options.aliasFn?.(op.transportId, "transport") ?? op.transportId,
      ...(op.transportId && board.transports[op.transportId]?.damaged && { transportDamaged: true }),
      guardedById: guardedById === null ? null : options.aliasFn?.(guardedById, board.units[guardedById] ? "unit" : "operative") ?? guardedById,
    };
  });
}
