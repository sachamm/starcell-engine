import { createContext } from "preact";
import { useContext } from "preact/hooks";
import { dropTarget } from "./drag.js";

export interface MoveTarget {
  readonly environId: string;
  readonly mover: string;
  readonly selected: boolean;
  readonly choose: () => void;
  readonly originEnvironId?: string | undefined;
  readonly isOrigin?: boolean | undefined;
  readonly actionHint?: string | undefined;
}

interface Destination {
  readonly routes: Map<string, MoveTarget>;
  readonly selected?: MoveTarget;
  readonly isOrigin?: boolean;
}

export const MoveTargets = createContext<ReadonlyMap<string, Destination>>(new Map());

// Register all routes before a pointer goes down. A quick drag can finish
// before the renderer has highlighted the newly selected piece.
export function uniqueMoves(options: readonly MoveTarget[]) {
  const moves = new Map<string, Destination>();
  const origins = new Set<string>();
  for (const option of options) {
    const { environId, mover, originEnvironId } = option;
    if (originEnvironId) origins.add(originEnvironId);
    const dest = moves.get(environId) ?? { routes: new Map<string, MoveTarget>() };
    // Keep the first route for a mover→destination pair so dropping still opens
    // the choice / boarding panel even when passenger variations exist.
    if (!dest.routes.has(mover)) dest.routes.set(mover, option);
    moves.set(environId, dest);
  }
  for (const [id, dest] of moves) {
    const selected = [...dest.routes.values()].filter(move => move.selected);
    moves.set(id, {
      ...dest,
      ...(selected.length === 1 && selected[0] ? { selected: selected[0] } : {}),
      ...(origins.has(id) ? { isOrigin: true } : {}),
    });
  }
  for (const originId of origins) {
    if (!moves.has(originId)) {
      moves.set(originId, { routes: new Map(), isOrigin: true });
    }
  }
  return moves;
}

export function useMoveTarget() {
  const moves = useContext(MoveTargets);
  return (id: string) => {
    const destination = moves.get(id);
    if (!destination) return {};
    return {
      ...(destination.selected ? {
        "data-move-target": id,
        "data-move-hint": destination.selected.actionHint ?? "Preview movement here",
      } : {}),
      ...(destination.isOrigin ? { "data-move-origin": id } : {}),
      ...(destination.routes.size > 0
        ? dropTarget("move", token => destination.routes.has(token), token => destination.routes.get(token)?.choose())
        : {}),
    };
  };
}
