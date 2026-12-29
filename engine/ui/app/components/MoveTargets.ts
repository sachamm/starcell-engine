import { createContext } from "preact";
import { useContext } from "preact/hooks";
import { dropTarget } from "./drag.js";

export interface MoveTarget {
  readonly environId: string;
  readonly mover: string;
  readonly selected: boolean;
  readonly choose: () => void;
}

interface Destination {
  readonly routes: Map<string, MoveTarget>;
  readonly selected?: MoveTarget;
}

export const MoveTargets = createContext<ReadonlyMap<string, Destination>>(new Map());

// Register all routes before a pointer goes down. A quick drag can finish
// before the renderer has highlighted the newly selected piece.
export function uniqueMoves(options: readonly MoveTarget[]) {
  const moves = new Map<string, Destination>();
  const ambiguous = new Set<string>();
  for (const option of options) {
    const { environId, mover } = option;
    const dest = moves.get(environId) ?? { routes: new Map<string, MoveTarget>() };
    const key = JSON.stringify([environId, mover]);
    if (dest.routes.has(mover)) ambiguous.add(key);
    if (ambiguous.has(key)) dest.routes.delete(mover);
    else dest.routes.set(mover, option);
    moves.set(environId, dest);
  }
  for (const [id, dest] of moves) {
    const selected = [...dest.routes.values()].filter(move => move.selected);
    if (selected.length === 1 && selected[0]) moves.set(id, { ...dest, selected: selected[0] });
  }
  return moves;
}

export function useMoveTarget() {
  const moves = useContext(MoveTargets);
  return (id: string) => {
    const destination = moves.get(id);
    return destination ? {
      ...(destination.selected ? { "data-move-target": id } : {}),
      ...dropTarget("move", token => destination.routes.has(token), token => destination.routes.get(token)?.choose()),
    } : {};
  };
}
