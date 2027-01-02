/**
 * Pure observer-safe Player Belief Overlay for Hidden HQ tracking.
 *
 * Strictly simulation-isolated (zero DOM/Node/Preact/host/hidden-state imports).
 * Consumes ONLY `ObservedStateV2`, the viewer's own authorized `ObservationEvent[]`,
 * and public `PublicCatalog` metadata.
 *
 * Non-interference guarantees:
 * - `hq.inTransitDetail` (and `hq.inTransit` / `hq.locationEnvironId`) are strictly
 *   Insurgent owner-only fields and are never inspected for Hegemony.
 * - Hegemony hypotheses derive strictly from public `hq.immutableFacts`,
 *   `hq.excludedPlanetIds`, public checkpoint status, and static public HQ sweep
 *   eligibility (`isEnvironPubliclyHqEligibleForSweep`).
 * - Suppresses the `"relocated to <destinationPlanetId>"` inference tag whenever
 *   public courier destruction occurred on a Control-Checkpoint arrival sighting.
 */

import type { PublicCatalog } from "../../core/catalog.js";
import type { HqMode } from "../../core/config.js";
import type { EnvironId, PlanetId, Role, SystemId } from "../../core/ids.js";
import type {
  ObservationEvent,
  ObservedHqImmutableFactV2,
  ObservedStateV2,
} from "../../core/observation.js";

export type BeliefCandidateStatus =
  | "owner_hq"
  | "owner_in_transit_destination"
  | "confirmed"
  | "suspected"
  | "candidate"
  | "swept_negative"
  | "excluded";

export interface BeliefCandidateSite {
  readonly environId: EnvironId;
  readonly planetId: PlanetId;
  readonly systemId: SystemId;
  readonly planetName: string;
  readonly environName: string;
  readonly excluded: boolean;
  readonly sweptNegativeCount: number;
  readonly lastNegativeSweepStrength: number | null;
  readonly lastNegativeSweepTurn: number | null;
  readonly confirmedTurn: number | null;
  readonly confirmedStale: boolean;
  readonly hasArrivalSighting: boolean;
  readonly hasDepartureSighting: boolean;
  readonly status: BeliefCandidateStatus;
  readonly weight: number;
}

export type BeliefInferenceTagKind =
  | "confirmed_hq"
  | "relocated_to_planet"
  | "departure_sighting"
  | "arrival_sighting"
  | "courier_destroyed"
  | "negative_search"
  | "planet_excluded"
  | "in_transit_owner_only";

export interface BeliefInferenceTag {
  readonly kind: BeliefInferenceTagKind;
  readonly planetId: PlanetId | null;
  readonly environId: EnvironId | null;
  readonly turn: number;
  readonly playerTurnOrdinal: number;
  readonly text: string;
}

export interface OwnerInTransitSummary {
  readonly originEnvironId: EnvironId;
  readonly originPlanetId: PlanetId;
  readonly destinationEnvironId: EnvironId;
  readonly destinationPlanetId: PlanetId;
  readonly departureDetected: boolean;
  readonly interruptedPendingCheckpoint: boolean;
}

export interface PublicBeliefOverlay {
  readonly viewerRole: Role;
  readonly hqMode: HqMode;
  readonly enabled: boolean;
  readonly destroyed: boolean;
  readonly excludedPlanetIds: readonly PlanetId[];
  readonly publicFacts: readonly ObservedHqImmutableFactV2[];
  readonly candidateSites: readonly BeliefCandidateSite[];
  readonly inferenceTags: readonly BeliefInferenceTag[];
  readonly suppressedRelocationInferences: readonly {
    readonly planetId: PlanetId;
    readonly turn: number;
    readonly playerTurnOrdinal: number;
    readonly reason: "courier_destroyed_on_checkpoint_arrival" | "variant_suppressed";
  }[];
  readonly ownerInTransit: OwnerInTransitSummary | null;
  readonly summary: string;
}

export interface PublicBeliefOverlayInput {
  readonly observed: ObservedStateV2;
  readonly events: readonly ObservationEvent[];
  readonly catalog: PublicCatalog;
  readonly archivedHqFacts?: readonly ObservedHqImmutableFactV2[];
  readonly activeSecretPlanetIds?: readonly PlanetId[];
}

/**
 * Pure public HQ sweep eligibility check matching `isEnvironPubliclyHqEligibleForSweep`.
 * Uses strictly public catalog metadata (zero hidden state).
 */
export function isEnvironPubliclyHqEligibleForSweepFromCatalog(
  catalog: PublicCatalog,
  systemId: SystemId,
  planetId: PlanetId,
  environId: EnvironId,
  activeSecretPlanetIds?: readonly PlanetId[],
): boolean {
  const sys = catalog.systems.find((s) => s.id === systemId);
  if (!sys || sys.hqForbidden === true) return false;
  const planet = sys.planets.find((p) => p.id === planetId);
  if (!planet) return false;
  const env = planet.environs.find((e) => e.id === environId);
  if (!env || env.isHqEligible === false) return false;
  const homeworlds = new Set(Object.values(catalog.populationHomeworlds ?? {}).flat());
  if (homeworlds.has(planetId)) return false;
  if (activeSecretPlanetIds?.includes(planetId)) return false;
  return true;
}

function collectPublicFacts(
  observed: ObservedStateV2,
  archivedHqFacts?: readonly ObservedHqImmutableFactV2[],
): readonly ObservedHqImmutableFactV2[] {
  if (observed.hq.mode === "disabled") return [];
  const raw: ObservedHqImmutableFactV2[] = [];
  if (archivedHqFacts !== undefined) {
    for (const fact of archivedHqFacts) raw.push(fact);
  }
  const activeFacts = observed.hq.immutableFacts ?? [];
  for (const fact of activeFacts) raw.push(fact);

  const byId = new Map<string, ObservedHqImmutableFactV2>();
  for (const fact of raw) {
    if (!byId.has(fact.id)) {
      byId.set(fact.id, fact);
    }
  }
  return [...byId.values()].sort(
    (a, b) =>
      a.turn - b.turn ||
      a.playerTurnOrdinal - b.playerTurnOrdinal ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

function findCourierDestructionAtCheckpointArrival(
  events: readonly ObservationEvent[],
  planetId: PlanetId | undefined,
  turn: number,
): boolean {
  for (const ev of events) {
    if (ev.turn !== turn) continue;
    const isDestructionEvent =
      ev.kind === "transport.destroyed_in_detection" ||
      ev.kind === "hq.courier_destroyed" ||
      ev.kind === "hq.relocation_interrupted";
    if (!isDestructionEvent) continue;
    const isCheckpointPhase =
      ev.phase === "control_checkpoint_recheck" ||
      ev.phase === "control_checkpoint_cleanup" ||
      ev.phase === "control_checkpoint_victory" ||
      ev.phase === "control_checkpoint_cooldown" ||
      ev.body["leg"] === "arrival" ||
      ev.body["transitStatus"] === "destroyed_at_arrival" ||
      ev.body["courierOutcome"] === "destroyed_at_arrival";
    if (!isCheckpointPhase) continue;
    const evPlanet =
      typeof ev.body["planetId"] === "string"
        ? ev.body["planetId"]
        : typeof ev.body["destinationPlanetId"] === "string"
          ? ev.body["destinationPlanetId"]
          : undefined;
    if (planetId === undefined || evPlanet === undefined || evPlanet === planetId) {
      return true;
    }
  }
  return false;
}

/**
 * Builds the pure, observer-safe Player Belief Overlay from V2 observations,
 * viewer-authorized events, and public catalog metadata.
 */
export function buildPublicBeliefOverlay(
  input: PublicBeliefOverlayInput,
): PublicBeliefOverlay {
  const { observed, events, catalog, archivedHqFacts, activeSecretPlanetIds } = input;
  const hqView = observed.hq;
  const viewerRole = observed.viewerRole;
  const effectiveHqMode: HqMode =
    hqView.mode !== "disabled"
      ? hqView.mode
      : (catalog.ruleset.hqMode ?? "disabled");

  if (hqView.mode === "disabled" || effectiveHqMode === "disabled") {
    return {
      viewerRole,
      hqMode: "disabled",
      enabled: false,
      destroyed: false,
      excludedPlanetIds: [],
      publicFacts: [],
      candidateSites: [],
      inferenceTags: [],
      suppressedRelocationInferences: [],
      ownerInTransit: null,
      summary: "Hidden HQ rules are disabled in this scenario.",
    };
  }

  const destroyed = hqView.destroyed;
  const excludedSet = new Set<PlanetId>(hqView.excludedPlanetIds ?? []);
  const publicFacts = collectPublicFacts(observed, archivedHqFacts);
  for (const fact of publicFacts) {
    if (fact.kind === "planet_excluded" && fact.planetId !== undefined) {
      excludedSet.add(fact.planetId);
    }
  }
  const excludedPlanetIds = [...excludedSet].sort();

  const planetNameById = new Map<PlanetId, string>();
  for (const sys of catalog.systems) {
    for (const p of sys.planets) {
      planetNameById.set(p.id, p.name);
    }
  }

  // Strictly Insurgent owner-only fields (never accessed for Hegemony!)
  const isOwner = viewerRole === "insurgent" && hqView.role === "insurgent";
  const ownerLocationEnvironId: EnvironId | null = isOwner ? hqView.locationEnvironId : null;
  const rawOwnerTransit = isOwner ? (hqView.inTransitDetail ?? hqView.inTransit ?? null) : null;
  const ownerInTransit: OwnerInTransitSummary | null =
    rawOwnerTransit !== null
      ? {
          originEnvironId: rawOwnerTransit.originEnvironId,
          originPlanetId: rawOwnerTransit.originPlanetId,
          destinationEnvironId: rawOwnerTransit.destinationEnvironId,
          destinationPlanetId: rawOwnerTransit.destinationPlanetId,
          departureDetected: rawOwnerTransit.departureDetected === true,
          interruptedPendingCheckpoint: rawOwnerTransit.interruptedPendingCheckpoint === true,
        }
      : null;

  // Variant check for permitted public inference B suppression (VAR-OB-05 / VAR-EO-14)
  const suppressInferenceB =
    catalog.ruleset.variantFlags.disableExposedHqInstantDefeat === true ||
    catalog.ruleset.variantFlags.graduatedEndgameWithoutInstantVictory === true;

  // Process public immutable facts chronologically
  const confirmedByEnviron = new Map<EnvironId, { turn: number; playerTurnOrdinal: number; planetId: PlanetId | undefined }>();
  const negativeSweepsByEnviron = new Map<EnvironId, { count: number; lastStrength: number | null; lastTurn: number | null }>();
  const arrivalSightingPlanets = new Set<PlanetId>();
  const departureSightingPlanets = new Set<PlanetId>();
  const inferenceTags: BeliefInferenceTag[] = [];
  const suppressedRelocationInferences: {
    readonly planetId: PlanetId;
    readonly turn: number;
    readonly playerTurnOrdinal: number;
    readonly reason: "courier_destroyed_on_checkpoint_arrival" | "variant_suppressed";
  }[] = [];

  let latestRelocationSightingOrdinal = -1;

  for (const fact of publicFacts) {
    switch (fact.kind) {
      case "hq_confirmed": {
        if (fact.environId !== undefined) {
          confirmedByEnviron.set(fact.environId, {
            turn: fact.turn,
            playerTurnOrdinal: fact.playerTurnOrdinal,
            planetId: fact.planetId,
          });
        }
        inferenceTags.push({
          kind: "confirmed_hq",
          planetId: fact.planetId ?? null,
          environId: fact.environId ?? null,
          turn: fact.turn,
          playerTurnOrdinal: fact.playerTurnOrdinal,
          text: fact.text,
        });
        break;
      }
      case "planet_excluded": {
        inferenceTags.push({
          kind: "planet_excluded",
          planetId: fact.planetId ?? null,
          environId: null,
          turn: fact.turn,
          playerTurnOrdinal: fact.playerTurnOrdinal,
          text: fact.text,
        });
        break;
      }
      case "negative_hq_search": {
        if (fact.environId !== undefined) {
          const prev = negativeSweepsByEnviron.get(fact.environId);
          negativeSweepsByEnviron.set(fact.environId, {
            count: (prev?.count ?? 0) + 1,
            lastStrength: fact.publicSearchStrength ?? prev?.lastStrength ?? null,
            lastTurn: fact.turn,
          });
        }
        inferenceTags.push({
          kind: "negative_search",
          planetId: fact.planetId ?? null,
          environId: fact.environId ?? null,
          turn: fact.turn,
          playerTurnOrdinal: fact.playerTurnOrdinal,
          text: fact.text,
        });
        break;
      }
      case "detected_transport_departure": {
        if (fact.planetId !== undefined) {
          departureSightingPlanets.add(fact.planetId);
        }
        inferenceTags.push({
          kind: "departure_sighting",
          planetId: fact.planetId ?? null,
          environId: null,
          turn: fact.turn,
          playerTurnOrdinal: fact.playerTurnOrdinal,
          text: fact.text,
        });
        break;
      }
      case "detected_transport_arrival": {
        const destPlanetId = fact.planetId;
        const courierDestroyedAtArrival = findCourierDestructionAtCheckpointArrival(
          events,
          destPlanetId,
          fact.turn,
        );
        inferenceTags.push({
          kind: "arrival_sighting",
          planetId: destPlanetId ?? null,
          environId: null,
          turn: fact.turn,
          playerTurnOrdinal: fact.playerTurnOrdinal,
          text: fact.text,
        });
        if (courierDestroyedAtArrival) {
          inferenceTags.push({
            kind: "courier_destroyed",
            planetId: destPlanetId ?? null,
            environId: null,
            turn: fact.turn,
            playerTurnOrdinal: fact.playerTurnOrdinal,
            text: `Courier transport destroyed during checkpoint arrival at ${destPlanetId !== undefined ? (planetNameById.get(destPlanetId) ?? destPlanetId) : "target planet"}; relocation did not complete.`,
          });
          if (destPlanetId !== undefined) {
            suppressedRelocationInferences.push({
              planetId: destPlanetId,
              turn: fact.turn,
              playerTurnOrdinal: fact.playerTurnOrdinal,
              reason: "courier_destroyed_on_checkpoint_arrival",
            });
          }
        } else if (destPlanetId !== undefined) {
          if (suppressInferenceB) {
            suppressedRelocationInferences.push({
              planetId: destPlanetId,
              turn: fact.turn,
              playerTurnOrdinal: fact.playerTurnOrdinal,
              reason: "variant_suppressed",
            });
          } else {
            arrivalSightingPlanets.add(destPlanetId);
            latestRelocationSightingOrdinal = Math.max(
              latestRelocationSightingOrdinal,
              fact.playerTurnOrdinal,
            );
            inferenceTags.push({
              kind: "relocated_to_planet",
              planetId: destPlanetId,
              environId: null,
              turn: fact.turn,
              playerTurnOrdinal: fact.playerTurnOrdinal,
              text: `relocated to ${destPlanetId}`,
            });
          }
        }
        break;
      }
      default:
        break;
    }
  }

  // Fixed-baseline disclosed location for Hegemony (publicly disclosed)
  const fixedDisclosedEnvironId: EnvironId | null =
    hqView.mode === "fixed_baseline" && hqView.role === "hegemony"
      ? hqView.disclosedLocationEnvironId
      : null;

  if (ownerInTransit !== null) {
    inferenceTags.push({
      kind: "in_transit_owner_only",
      planetId: ownerInTransit.destinationPlanetId,
      environId: ownerInTransit.destinationEnvironId,
      turn: observed.turn,
      playerTurnOrdinal: observed.playerTurnOrdinal ?? observed.turn,
      text: `HQ in transit from ${planetNameById.get(ownerInTransit.originPlanetId) ?? ownerInTransit.originPlanetId} to ${planetNameById.get(ownerInTransit.destinationPlanetId) ?? ownerInTransit.destinationPlanetId} (owner only).`,
    });
  }

  // Build candidate sites strictly from public HQ sweep eligibility
  interface RawCandidate {
    readonly environId: EnvironId;
    readonly planetId: PlanetId;
    readonly systemId: SystemId;
    readonly planetName: string;
    readonly environName: string;
    readonly excluded: boolean;
    readonly sweptNegativeCount: number;
    readonly lastNegativeSweepStrength: number | null;
    readonly lastNegativeSweepTurn: number | null;
    readonly confirmedTurn: number | null;
    readonly confirmedStale: boolean;
    readonly hasArrivalSighting: boolean;
    readonly hasDepartureSighting: boolean;
    readonly status: BeliefCandidateStatus;
    readonly rawScore: number;
  }

  const rawCandidates: RawCandidate[] = [];
  for (const sys of catalog.systems) {
    for (const planet of sys.planets) {
      for (const env of planet.environs) {
        if (
          !isEnvironPubliclyHqEligibleForSweepFromCatalog(
            catalog,
            sys.id,
            planet.id,
            env.id,
            activeSecretPlanetIds,
          )
        ) {
          continue;
        }
        const excluded = excludedSet.has(planet.id);
        const sweep = negativeSweepsByEnviron.get(env.id);
        const confirmed = confirmedByEnviron.get(env.id);
        const isFixedDisclosed = fixedDisclosedEnvironId === env.id;
        const confirmedStale =
          confirmed !== undefined &&
          effectiveHqMode === "relocatable_extension" &&
          latestRelocationSightingOrdinal > confirmed.playerTurnOrdinal;
        const hasArrivalSighting = arrivalSightingPlanets.has(planet.id);
        const hasDepartureSighting = departureSightingPlanets.has(planet.id);

        let status: BeliefCandidateStatus;
        let rawScore = 0;
        if (destroyed) {
          status = excluded ? "excluded" : "candidate";
          rawScore = 0;
        } else if (isOwner && ownerLocationEnvironId === env.id) {
          status = "owner_hq";
          rawScore = 1;
        } else if (isOwner && ownerInTransit?.destinationEnvironId === env.id) {
          status = "owner_in_transit_destination";
          rawScore = 0;
        } else if (excluded) {
          status = "excluded";
          rawScore = 0;
        } else if (isFixedDisclosed || (confirmed !== undefined && !confirmedStale)) {
          status = "confirmed";
          rawScore = 4;
        } else if (hasArrivalSighting) {
          status = "suspected";
          rawScore = 2;
        } else if (sweep !== undefined && sweep.count > 0) {
          status = "swept_negative";
          rawScore = 0.5 / (1 + sweep.count);
        } else {
          status = "candidate";
          rawScore = 1;
        }

        rawCandidates.push({
          environId: env.id,
          planetId: planet.id,
          systemId: sys.id,
          planetName: planet.name,
          environName: env.name,
          excluded,
          sweptNegativeCount: sweep?.count ?? 0,
          lastNegativeSweepStrength: sweep?.lastStrength ?? null,
          lastNegativeSweepTurn: sweep?.lastTurn ?? null,
          confirmedTurn: confirmed?.turn ?? (isFixedDisclosed ? observed.turn : null),
          confirmedStale,
          hasArrivalSighting,
          hasDepartureSighting,
          status,
          rawScore,
        });
      }
    }
  }

  const totalScore = rawCandidates.reduce((sum, c) => sum + c.rawScore, 0);
  const candidateSites: BeliefCandidateSite[] = rawCandidates.map((c) => ({
    environId: c.environId,
    planetId: c.planetId,
    systemId: c.systemId,
    planetName: c.planetName,
    environName: c.environName,
    excluded: c.excluded,
    sweptNegativeCount: c.sweptNegativeCount,
    lastNegativeSweepStrength: c.lastNegativeSweepStrength,
    lastNegativeSweepTurn: c.lastNegativeSweepTurn,
    confirmedTurn: c.confirmedTurn,
    confirmedStale: c.confirmedStale,
    hasArrivalSighting: c.hasArrivalSighting,
    hasDepartureSighting: c.hasDepartureSighting,
    status: c.status,
    weight: totalScore > 0 ? c.rawScore / totalScore : 0,
  }));

  const activeCount = candidateSites.filter((c) => !c.excluded).length;
  const summary = destroyed
    ? "Hidden HQ has been destroyed."
    : isOwner && ownerLocationEnvironId !== null
      ? ownerInTransit !== null
        ? `HQ currently at ${ownerLocationEnvironId}; relocation in transit to ${ownerInTransit.destinationEnvironId}.`
        : `HQ currently located at ${ownerLocationEnvironId}.`
      : `${activeCount} publicly HQ-eligible candidate site${activeCount === 1 ? "" : "s"} (${excludedPlanetIds.length} excluded planet${excludedPlanetIds.length === 1 ? "" : "s"}).`;

  return {
    viewerRole,
    hqMode: effectiveHqMode,
    enabled: true,
    destroyed,
    excludedPlanetIds,
    publicFacts,
    candidateSites,
    inferenceTags,
    suppressedRelocationInferences,
    ownerInTransit,
    summary,
  };
}
