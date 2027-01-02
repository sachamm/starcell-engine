export interface HqFactInput {
  readonly kind: "hq_confirmed" | "negative_hq_search" | "planet_excluded"
    | "detected_transport_departure" | "detected_transport_arrival";
  readonly turn: number;
  readonly playerTurnOrdinal: number;
  readonly planetId: string;
  readonly environId?: string;
  readonly publicSearchStrength?: number;
}

/** Construct only public facts. Never copy a wider transit or search object into the result. */
export function createHqFact(seq: number, input: HqFactInput) {
  const { kind, turn, playerTurnOrdinal, planetId, environId, publicSearchStrength } = input;
  const base = { id: "hq_fact_" + seq, kind, turn, playerTurnOrdinal, planetId };
  switch (kind) {
    case "detected_transport_departure":
    case "detected_transport_arrival": {
      const direction = kind === "detected_transport_departure" ? "departure" : "arrival";
      return Object.freeze({ ...base, text: `Detected transport ${direction} at ${planetId}, T${turn}` });
    }
    case "planet_excluded":
      return Object.freeze({ ...base, text: `Excluded ${planetId} as of T${turn}` });
    case "hq_confirmed":
    case "negative_hq_search":
      if (environId === undefined || (kind === "negative_hq_search" && publicSearchStrength === undefined)) {
        throw new RangeError("Incomplete HQ observation.");
      }
      return Object.freeze({
        ...base, environId, ...(publicSearchStrength === undefined ? {} : { publicSearchStrength }),
        text: kind === "hq_confirmed" ? `HQ confirmed at ${environId}, T${turn}`
          : `Negative HQ search at ${environId} (strength ${publicSearchStrength}), T${turn}`,
      });
  }
}

export interface SweepObservation extends Omit<HqFactInput, "kind"> {
  readonly environId: string;
  readonly publicSearchStrength: number;
  readonly found: boolean;
  readonly hqPresent: boolean;
}

export function resolveHqSweepResult(seq: number, input: SweepObservation) {
  const found = input.found && input.hqPresent;
  return {
    found, revealedHq: found,
    emittedFact: createHqFact(seq, { ...input, kind: found ? "hq_confirmed" : "negative_hq_search" }),
  };
}

export interface CourierEvent {
  readonly transportId?: string;
  readonly ownerOperativeId?: string | null;
  readonly zone?: string;
  readonly status?: string;
  readonly operativeId?: string;
  readonly damaged?: boolean;
  readonly lane?: string;
}

export function isCourierTransitIrreversiblyInterrupted(
  event: CourierEvent, transit: { readonly transportId: string; readonly pilotId: string },
): boolean {
  if (event.operativeId === transit.pilotId &&
      (event.lane === "eliminated" || event.lane === "prisoner" || event.status === "in_drift" ||
       event.status === "captured" || event.status === "eliminated")) return true;
  return event.transportId === transit.transportId && (
    (event.ownerOperativeId !== undefined && event.ownerOperativeId !== transit.pilotId) ||
    event.zone === "removed" || event.zone === "deck" || event.zone === "in_drift" || event.status === "in_drift"
  );
}
