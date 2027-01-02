import { compareOrdinal } from "../canonical.js";
import type { EnvironId, Role } from "../ids.js";
import type { AliasFn } from "./military.js";
import type { StarSystemBoardState } from "../state.js";
import type { ObservedMissionGroup } from "./types.js";

/**
 * Projects active mission groups in `environId` for `viewerRole`.
 * Phase 1 enforces `missionAssignmentsVisible: true`; member lists and groups are sorted
 * deterministically by ordinal ID. Never exposes undeclared possessions.
 */
export function projectEnvironMissionGroups(
  board: StarSystemBoardState,
  environId: EnvironId,
  viewerRole: Role,
  options: { isProvince?: boolean; aliasFn?: AliasFn; orbitPlanetId?: string } = {},
): ObservedMissionGroup[] {
  const province = options.isProvince ?? board.province !== undefined;
  return Object.values(board.missionGroups)
    .filter(group => !group.completed && (group.location?.kind === "orbit"
      ? group.location.planetId === options.orbitPlanetId
      : options.orbitPlanetId === undefined && group.environId === environId))
    .sort(province ? (a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0)
      : (a, b) => compareOrdinal(a.id, b.id))
    .map((group, creationRank) => {
      const { sovereignIds } = group as { sovereignIds?: readonly string[] };
      return {
        id: options.aliasFn?.(group.id, "group") ?? group.id,
        ...(province && {
          ...(group.missionDefId !== undefined && { missionDefId: group.missionDefId }),
          ...(sovereignIds && { sovereignIds: [...sovereignIds] }),
          ...(group.creationOrdinal !== undefined && { creationRank }),
        }),
        ...(group.searchedThisPhase && { searchedThisPhase: true }),
        role: group.role,
        environId: group.environId,
        missionCode: group.missionCode,
        ...(group.role === viewerRole && group.targetOperativeId && { targetOperativeId: options.aliasFn?.(group.targetOperativeId, "operative") ?? group.targetOperativeId }),
        memberIds: province ? group.memberIds.map(id => options.aliasFn?.(id, "operative") ?? id) : [...group.memberIds].sort(compareOrdinal),
        ...(group.role === viewerRole && group.declaredPossessionIds.length && { declaredPossessionIds: [...group.declaredPossessionIds] }),
        isCamp: group.isCamp,
        accumulatedLetters: group.accumulatedLetters,
        ...(group.bonusDrawDelta && { bonusDrawDelta: group.bonusDrawDelta }),
        aborted: group.aborted,
      };
    });
}
