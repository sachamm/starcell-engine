import { computeHqFactDigest, HQ_IMMUTABLE_FACT_CAP } from "../../core/scv3-codec.js";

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
  const drift = event.status === "in_drift" || event.status === "minor_drift" || event.status === "deep_drift";
  if (event.operativeId === transit.pilotId &&
      (event.lane === "eliminated" || event.lane === "prisoner" || drift ||
       event.status === "captured" || event.status === "eliminated")) return true;
  return event.transportId === transit.transportId && (
    (event.ownerOperativeId !== undefined && event.ownerOperativeId !== transit.pilotId) ||
    event.zone === "removed" || event.zone === "deck" || event.zone === "in_drift" || drift
  );
}

export { HQ_IMMUTABLE_FACT_CAP };

export function createTransportSighting(seq: number, leg: "departure" | "arrival",
  turn: number, playerTurnOrdinal: number, planetId: string) {
  return createHqFact(seq, { kind: leg === "departure" ? "detected_transport_departure" :
    "detected_transport_arrival", turn, playerTurnOrdinal, planetId });
}

interface PublicFact extends Omit<HqFactInput, "planetId"> {
  readonly id: string;
  readonly planetId?: string;
}

export function hqFactDigest(facts: readonly PublicFact[], planets: readonly string[], environs: readonly string[]) {
  return computeHqFactDigest(facts.map(f => ({
    seq: Number(f.id.slice("hq_fact_".length)), kind: f.kind, turn: f.turn,
    playerTurnOrdinal: f.playerTurnOrdinal, planetOrdinal: planets.indexOf(f.planetId!),
    environOrdinal: f.environId === undefined ? null : environs.indexOf(f.environId),
    publicSearchStrength: f.publicSearchStrength ?? null,
  })));
}

export function rolloverHqFacts<T extends PublicFact>(active: readonly T[], archived: readonly T[],
  planets: readonly string[], environs: readonly string[]) {
  // Exclusions and the most recent confirmation at each site remain in the active view.
  const latest = new Map<string, T>();
  for (const f of active) if (f.kind === "hq_confirmed") latest.set(f.environId!, f);
  const pinned = new Set(active.filter(f => f.kind === "planet_excluded" || latest.get(f.environId!) === f));
  const spill = new Set(active.filter(f => !pinned.has(f)).slice(0, Math.max(0, active.length - HQ_IMMUTABLE_FACT_CAP)));
  const archivedHqFacts = Object.freeze([...archived, ...spill]);
  return {
    hegemonyImmutableFacts: Object.freeze(active.filter(f => !spill.has(f))), archivedHqFacts,
    hqFactDigest: hqFactDigest(archivedHqFacts, planets, environs),
  };
}

interface OrbitalMember {
  readonly ownerRole: string;
  readonly actualPublicOrbitPlanetId: string | null;
  readonly creationOrdinal: number;
}
interface OrbitalTransport extends OrbitalMember {
  readonly ownerPilotId: string;
  readonly passengers: number;
  readonly pilotPassengerCountingCompanions: number;
  readonly manifestTransportIndex: number;
}
interface OrbitalBundle extends OrbitalMember {
  readonly operativeId: string;
  readonly seatCost: number;
  readonly manifestCharacterIndex: number;
}

/** The pilot and every indivisible bundle left without a seat on a surviving ship. */
export function packOrbitalDependants(input: {
  readonly courierRole: string;
  readonly actualPublicOrbitPlanetId: string;
  readonly courierPilotId: string;
  readonly survivingTransports: readonly OrbitalTransport[];
  readonly candidateBundles: readonly OrbitalBundle[];
}): readonly string[] {
  const local = (m: OrbitalMember) => m.ownerRole === input.courierRole &&
    m.actualPublicOrbitPlanetId === input.actualPublicOrbitPlanetId;
  const ships = input.survivingTransports.filter(local).sort((a, b) =>
    a.manifestTransportIndex - b.manifestTransportIndex || a.creationOrdinal - b.creationOrdinal);
  const protectedIds = new Set([input.courierPilotId, ...ships.map(t => t.ownerPilotId)]);
  const bundles = input.candidateBundles.filter(b => local(b) && !protectedIds.has(b.operativeId))
    .sort((a, b) => a.manifestCharacterIndex - b.manifestCharacterIndex || a.creationOrdinal - b.creationOrdinal);
  const canonical = (caps: number[]) => caps.filter(n => n > 0).sort((a, b) => a - b);
  const capacities = canonical(ships.map(t => t.passengers - 1 - t.pilotPassengerCountingCompanions));
  // High bits represent earlier manifest entries. Compare masks only after count and heads.
  const bit = (i: number) => 1n << BigInt(bundles.length - i - 1);
  const empty = { count: 0, heads: 0, mask: 0n };
  type Plan = typeof empty;
  const better = (a: Plan, b: Plan) => a.count !== b.count ? a.count > b.count :
    a.heads !== b.heads ? a.heads > b.heads : a.mask > b.mask;
  // Place larger bundles first. The mask still scores the original manifest order.
  const order = bundles.map((b, index) => ({ index, cost: b.seatCost })).sort((a, b) => b.cost - a.cost);
  const memo = new Map<string, Plan>();
  function solve(i: number, caps: number[]): Plan {
    if (i === bundles.length || !caps.length) return empty;
    const key = i + ":" + caps.join(",");
    const hit = memo.get(key);
    if (hit) return hit;
    const { cost, index } = order[i]!;
    // A uniform suffix has a closed-form optimum even when the fleet is nearly full.
    if (cost === order.at(-1)!.cost) {
      const slots = caps.reduce((sum, capacity) => sum + Math.floor(capacity / cost), 0);
      const count = Math.min(order.length - i, slots);
      let mask = 0n;
      for (let k = i; k < i + count; k++) mask |= bit(order[k]!.index);
      return { count, heads: count * cost, mask };
    }
    let best = empty;
    for (let j = 0; j < caps.length; j++) {
      const room = caps[j]!;
      if (room < cost || room === caps[j - 1]) continue;
      const residual = caps.slice();
      residual[j] = room - cost;
      const tail = solve(i + 1, canonical(residual));
      const plan = { count: tail.count + 1, heads: tail.heads + cost, mask: tail.mask | bit(index) };
      if (better(plan, best)) best = plan;
      if (best.count === bundles.length - i) break;
    }
    if (best.count < bundles.length - i) {
      const skipped = solve(i + 1, caps);
      if (better(skipped, best)) best = skipped;
    }
    memo.set(key, best);
    return best;
  }
  const seated = solve(0, capacities).mask;
  return [input.courierPilotId, ...bundles.filter((_, i) => !(seated & bit(i))).map(b => b.operativeId)];
}
