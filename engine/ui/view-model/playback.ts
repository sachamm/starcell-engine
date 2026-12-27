import type {
  ObservedState,
  PresentationBeat,
  Role,
  ViewUpdate,
  ViewVersion,
} from "../../core/client.js";

/**
 * Immutable step-by-step playback queue for PresentationBeat streams (v5 §5.3).
 * Guarantees that Skip, Instant, Fast, and Normal converge to the exact same
 * final displayedObserved state, applied log entries, and causal breadcrumbs.
 * Compiles under tsconfig.sim.json (zero DOM / timers / Node globals).
 */

export type PlaybackSpeed = "Normal" | "Fast" | "Instant" | "Skip";

export const PLAYBACK_SPEEDS: readonly PlaybackSpeed[] = [
  "Normal",
  "Fast",
  "Instant",
  "Skip",
] as const;

export const PLAYBACK_DELAY_MS: Readonly<Record<PlaybackSpeed, number>> = {
  Normal: 650,
  Fast: 220,
  Instant: 0,
  Skip: 0,
};

export interface PlaybackLogEntry {
  readonly beatId: string;
  readonly seq: number;
  readonly kind: string;
  readonly actorRole: Role | null;
  readonly summary: string;
  readonly causalParentSeq: number | null;
  readonly procedureRoot: string | null;
  readonly breadcrumb: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface PlaybackState {
  readonly speed: PlaybackSpeed;
  readonly queue: readonly PresentationBeat[];
  readonly applied: readonly PlaybackLogEntry[];
  readonly currentBeat: PresentationBeat | null;
  readonly latestView: ViewVersion | null;
  readonly latestObserved: ObservedState | null;
  readonly displayedObserved: ObservedState | null;
  readonly inputUnlocked: boolean;
  readonly lastAnnouncement: string;
}

export function formatCausalBreadcrumb(
  beat: PresentationBeat,
  applied: readonly PlaybackLogEntry[],
): string {
  const parts: string[] = [];
  if (beat.procedureRoot !== null && beat.procedureRoot.length > 0) {
    parts.push(beat.procedureRoot);
  }
  if (beat.causalParentSeq !== null) {
    const parent = applied.find((entry) => entry.seq === beat.causalParentSeq);
    if (parent !== undefined) {
      parts.push(`#${parent.seq} ${parent.summary}`);
    } else {
      parts.push(`#${beat.causalParentSeq}`);
    }
  }
  parts.push(`#${beat.seq} ${beat.summary}`);
  return parts.join(" → ");
}

function toLogEntry(
  beat: PresentationBeat,
  applied: readonly PlaybackLogEntry[],
): PlaybackLogEntry {
  return {
    beatId: beat.beatId,
    seq: beat.seq,
    kind: beat.kind,
    actorRole: beat.actorRole,
    summary: beat.summary,
    causalParentSeq: beat.causalParentSeq,
    procedureRoot: beat.procedureRoot,
    breadcrumb: formatCausalBreadcrumb(beat, applied),
    detail: beat.detail,
  };
}

export function createPlaybackState(
  speed: PlaybackSpeed = "Normal",
  initialObserved: ObservedState | null = null,
  initialView: ViewVersion | null = null,
): PlaybackState {
  return {
    speed,
    queue: [],
    applied: [],
    currentBeat: null,
    latestView: initialView,
    latestObserved: initialObserved,
    displayedObserved: initialObserved,
    inputUnlocked: true,
    lastAnnouncement: "",
  };
}

export function skipAllPlaybackBeats(state: PlaybackState): PlaybackState {
  if (state.queue.length === 0) {
    return {
      ...state,
      displayedObserved: state.latestObserved,
      inputUnlocked: true,
    };
  }
  const nextApplied: PlaybackLogEntry[] = [...state.applied];
  let lastBeat: PresentationBeat | null = state.currentBeat;
  for (const beat of state.queue) {
    const entry = toLogEntry(beat, nextApplied);
    nextApplied.push(entry);
    lastBeat = beat;
  }
  return {
    ...state,
    queue: [],
    applied: nextApplied,
    currentBeat: lastBeat,
    displayedObserved: state.latestObserved,
    inputUnlocked: true,
    lastAnnouncement: lastBeat !== null ? lastBeat.summary : state.lastAnnouncement,
  };
}

export function advancePlaybackBeat(state: PlaybackState): PlaybackState {
  const nextBeat = state.queue[0];
  if (nextBeat === undefined) {
    return {
      ...state,
      displayedObserved: state.latestObserved,
      inputUnlocked: true,
    };
  }
  const remaining = state.queue.slice(1);
  const entry = toLogEntry(nextBeat, state.applied);
  const nextApplied = [...state.applied, entry];
  const drained = remaining.length === 0;
  return {
    ...state,
    queue: remaining,
    applied: nextApplied,
    currentBeat: nextBeat,
    displayedObserved: drained ? state.latestObserved : state.displayedObserved,
    inputUnlocked: drained,
    lastAnnouncement: nextBeat.summary,
  };
}

export function setPlaybackSpeed(state: PlaybackState, speed: PlaybackSpeed): PlaybackState {
  const updated: PlaybackState = { ...state, speed };
  if (speed === "Instant" || speed === "Skip") {
    return skipAllPlaybackBeats(updated);
  }
  return updated;
}

export function enqueueViewUpdate<R extends Role>(
  state: PlaybackState,
  update: ViewUpdate<R>,
): PlaybackState {
  const mergedQueue = [...state.queue, ...update.beats];
  const nextState: PlaybackState = {
    ...state,
    queue: mergedQueue,
    latestView: update.view,
    latestObserved: update.observed,
    displayedObserved: mergedQueue.length === 0 ? update.observed : (state.displayedObserved ?? update.observed),
    inputUnlocked: mergedQueue.length === 0,
  };

  if (state.speed === "Instant" || state.speed === "Skip") {
    return skipAllPlaybackBeats(nextState);
  }
  return nextState;
}
