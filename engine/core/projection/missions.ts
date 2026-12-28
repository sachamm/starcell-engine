import { compareOrdinal } from "../canonical.js";
import type { EnvironId, Role } from "../ids.js";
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
): ObservedMissionGroup[] {
  return Object.values(board.missionGroups)
    .filter((group) => group.environId === environId && !group.completed)
    .sort((a, b) => compareOrdinal(a.id, b.id))
    .map((group) => ({
      id: group.id,
      ...(group.searchedThisPhase && { searchedThisPhase: true }),
      role: group.role,
      environId: group.environId,
      missionCode: group.missionCode,
      ...(group.role === viewerRole && group.targetOperativeId && { targetOperativeId: group.targetOperativeId }),
      memberIds: [...group.memberIds].sort(compareOrdinal),
      ...(group.role === viewerRole && group.declaredPossessionIds.length && { declaredPossessionIds: [...group.declaredPossessionIds] }),
      isCamp: group.isCamp,
      accumulatedLetters: group.accumulatedLetters,
      ...(group.bonusDrawDelta && { bonusDrawDelta: group.bonusDrawDelta }),
      aborted: group.aborted,
    }));
}
