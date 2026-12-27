/**
 * Pure helper for appending role-safe PresentationBeats to GalacticState.
 */

import type { EntityId, Role } from "../../core/ids.js";
import type { BoardPatch, PresentationBeat } from "../../core/presentation.js";
import type { GalacticState } from "./types.js";

export function appendPresentationBeat(
  state: GalacticState,
  params: {
    readonly kind: string;
    readonly actorRole: Role | null;
    readonly procedureRoot: string | null;
    readonly summary: string;
    readonly detail?: Readonly<Record<string, unknown>>;
    readonly patches?: readonly BoardPatch[];
    readonly causalParentSeq?: number | null;
  },
): { readonly state: GalacticState; readonly beat: PresentationBeat } {
  const seq = state.nextBeatSeq;
  const beat: PresentationBeat = Object.freeze({
    beatId: `gal-beat-${seq}`,
    seq,
    kind: params.kind,
    actorRole: params.actorRole,
    causalParentSeq: params.causalParentSeq ?? null,
    procedureRoot: params.procedureRoot,
    summary: params.summary,
    detail: Object.freeze({ ...(params.detail ?? {}) }),
    patches: Object.freeze([...(params.patches ?? [])]),
  });

  return {
    beat,
    state: {
      ...state,
      nextBeatSeq: seq + 1,
      presentationBeats: [...state.presentationBeats, beat],
    },
  };
}

export function makePatch(
  kind: string,
  entityIds: readonly EntityId[],
  detail: Readonly<Record<string, unknown>> = {},
): BoardPatch {
  return Object.freeze({
    kind,
    entityIds: Object.freeze([...entityIds]),
    detail: Object.freeze({ ...detail }),
  });
}
