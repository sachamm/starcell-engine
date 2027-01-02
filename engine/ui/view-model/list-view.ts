import { resolveCharacterDef } from "../../core/character-resolve.js";
import { personalOffMapRoster, provinceObservation, provinceStacks } from "./deployment.js";
import type {
  ObservedState,
  PublicCatalog,
  Role,
} from "../../core/client.js";
import type {
  ObservedEnviron,
  ObservedMilitaryEntry,
  ObservedOperative,
  ObservedPlanet,
} from "../../core/projection/types.js";
import { formatLoyaltyLevel, partitionEnvironOperativeLanes } from "./odds-card.js";

/**
 * Accessible screen-reader List View projection of the star system state (v5 §5.1).
 * Pure simulation-isolated TypeScript (compiles under tsconfig.sim.json).
 */

export interface ListViewPlanetRow {
  readonly planetId: string;
  readonly planetName: string;
  readonly controlStateLabel: string;
  readonly actualControllerLabel: string;
  readonly loyaltyLabel: string;
  readonly pdbLabel: string;
  readonly coupMarker: boolean;
  readonly popularSurgeLabel: string;
  readonly totalMilitaryUnits: number;
  readonly totalOperatives: number;
}

export interface ListViewEnvironRow {
  readonly planetId: string;
  readonly planetName: string;
  readonly environId: string;
  readonly environName: string;
  readonly environType: string;
  readonly size: number;
  readonly resourceRating: number;
  readonly coupRating: number;
  readonly reactionStatusLabel: "available" | "used" | "not eligible";
  readonly militarySummary: string;
  readonly withMilitaryCount: number;
  readonly missionReadyCount: number;
  readonly prisonerCount: number;
  readonly missionSummary: string;
  readonly hasInsurgentCamp: boolean;
}

export interface ListViewOperativeRow {
  readonly operativeId: string;
  readonly operativeName: string;
  readonly role: Role;
  readonly roleLabel: string;
  readonly locationLabel: string;
  readonly laneLabel: string;
  readonly wounds: number;
  readonly detectionLabel: string;
  readonly healingReadinessLabel: "Heals if idle" | "Acted: won't heal" | "Healthy";
}

export type LocationKey =
  | { readonly kind: "system"; readonly systemId: string }
  | { readonly kind: "lane"; readonly fromSystemId: string; readonly toSystemId: string }
  | { readonly kind: "orbit"; readonly planetId: string }
  | { readonly kind: "planet"; readonly planetId: string }
  | { readonly kind: "drift"; readonly driftId: string }
  | { readonly kind: "environ"; readonly environId: string }
  | { readonly kind: "off_map"; readonly role: Role };

export const LIST_GROUPS = ["Star Systems", "Jump Lanes & Hazards", "Orbit Stacks", "Planets",
  "Environs", "Characters", "Military Units", "Possessions & Transports", "Missions & Camps",
  "HQ Pins & Pings"] as const;

export interface ListEntityRow {
  readonly id: string;
  readonly label: string;
  readonly location: LocationKey;
  readonly status?: string;
  readonly templateId?: string;
  readonly originEnvironId?: string | null;
  readonly releaseOrder?: number;
}
type Groups = Record<typeof LIST_GROUPS[number], ListEntityRow[]>;

export interface StarSystemListViewModel {
  readonly groups: { readonly [K in keyof Groups]: readonly ListEntityRow[] };
  readonly systemName: string;
  readonly viewerRole: Role;
  readonly turn: number;
  readonly phase: string;
  readonly planets: readonly ListViewPlanetRow[];
  readonly environs: readonly ListViewEnvironRow[];
  readonly operatives: readonly ListViewOperativeRow[];
}

function formatControlState(state: ObservedPlanet["controlState"]): string {
  switch (state) {
    case "hegemony_controlled":
      return "Hegemony Controlled";
    case "rebellion":
      return "Rebellion";
    case "insurgent_controlled":
      return "Insurgent Controlled";
    case "rebellion_stopped":
      return "Rebellion Stopped";
  }
}

function formatRoleLabel(role: Role): string {
  return role === "insurgent" ? "Insurgent" : "Hegemony";
}

function formatControllerLabel(controller: ObservedPlanet["actualController"]): string {
  if (controller === "neither") {
    return "Neither";
  }
  return formatRoleLabel(controller);
}

function formatReactionLabel(
  status: ObservedEnviron["reactionStatus"],
): "available" | "used" | "not eligible" {
  return status === "not_eligible" ? "not eligible" : status;
}

function summarizeMilitary(entries: readonly ObservedMilitaryEntry[]): {
  readonly totalUnits: number;
  readonly summary: string;
} {
  let insurgentSp = 0;
  let insurgentUnits = 0;
  let hegemonyRevealedSp = 0;
  let hegemonyRevealedUnits = 0;
  let hegemonyConcealedCount = 0;

  for (const entry of entries) {
    if (entry.kind === "concealed_stack") {
      hegemonyConcealedCount += entry.count;
    } else if (entry.role === "insurgent") {
      insurgentUnits += 1;
      insurgentSp += entry.environCombat;
    } else {
      hegemonyRevealedUnits += 1;
      hegemonyRevealedSp += entry.environCombat;
    }
  }

  const parts: string[] = [];
  if (insurgentUnits > 0) {
    parts.push(`INS ${insurgentUnits}u (${insurgentSp} SP)`);
  }
  if (hegemonyRevealedUnits > 0) {
    parts.push(`HEG ${hegemonyRevealedUnits}u (${hegemonyRevealedSp} SP)`);
  }
  if (hegemonyConcealedCount > 0) {
    parts.push(`HEG ${hegemonyConcealedCount} concealed`);
  }

  return {
    totalUnits: insurgentUnits + hegemonyRevealedUnits + hegemonyConcealedCount,
    summary: parts.length > 0 ? parts.join(" · ") : "None",
  };
}

export function formatOperativeLaneLabel(lane: ObservedOperative["lane"]): string {
  switch (lane) {
    case "military_stack":
      return "With Military";
    case "mission_stack":
      return "Mission-Ready";
    case "prisoner":
      return "Prisoner";
    case "in_transit":
      return "In Transit";
    case "eliminated":
      return "Eliminated";
    case "reserve":
      return "Reserve";
  }
}

export function buildStarSystemListView(
  observed: ObservedState,
  catalog: PublicCatalog,
): StarSystemListViewModel {

  const planetNameById = new Map<string, string>();
  const environDefById = new Map<
    string,
    { readonly name: string; readonly environType: string; readonly size: number; readonly resourceRating: number; readonly coupRating: number }
  >();

  for (const system of catalog.systems) {
    for (const p of system.planets) {
      planetNameById.set(p.id, p.name);
      for (const e of p.environs) {
        environDefById.set(e.id, {
          name: e.name,
          environType: e.environType,
          size: e.size,
          resourceRating: e.resourceRating,
          coupRating: e.coupRating ?? 0,
        });
      }
    }
  }


  const planetRows: ListViewPlanetRow[] = [];
  const environRows: ListViewEnvironRow[] = [];
  const operativeRows: ListViewOperativeRow[] = [];

  for (const planet of observed.planets ?? []) {
    const planetName = planetNameById.get(planet.id) ?? planet.id;
    let planetMilitary = 0;
    let planetOperatives = 0;

    for (const env of planet.environs) {
      const def = environDefById.get(env.id);
      const environName = def?.name ?? env.id;
      const mil = summarizeMilitary(env.military);
      planetMilitary += mil.totalUnits;
      planetOperatives += env.operatives.length;

      const lanes = partitionEnvironOperativeLanes(env.operatives);
      const missionSummary =
        env.missionGroups.length > 0
          ? env.missionGroups
              .map(
                (mg) =>
                  `${mg.missionCode} (${mg.accumulatedLetters} letters${mg.aborted ? ", aborted" : ""})`,
              )
              .join(", ")
          : "None";

      environRows.push({
        planetId: planet.id,
        planetName,
        environId: env.id,
        environName,
        environType: def?.environType ?? "urban",
        size: def?.size ?? 2,
        resourceRating: def?.resourceRating ?? 1,
        coupRating: def?.coupRating ?? 0,
        reactionStatusLabel: formatReactionLabel(env.reactionStatus),
        militarySummary: mil.summary,
        withMilitaryCount: lanes.withMilitary.length,
        missionReadyCount: lanes.missionReady.length,
        prisonerCount: lanes.prisoners.length,
        missionSummary,
        hasInsurgentCamp: env.hasInsurgentCamp,
      });

      for (const op of env.operatives) {
        const healingReadinessLabel: ListViewOperativeRow["healingReadinessLabel"] =
          op.wounds === 0
            ? "Healthy"
            : op.actedThisTurn
              ? "Acted: won't heal"
              : "Heals if idle";

        operativeRows.push({
          operativeId: op.id,
          operativeName: resolveCharacterDef(catalog, op)?.name ?? op.id,
          role: op.role,
          roleLabel: formatRoleLabel(op.role),
          locationLabel: `${planetName} — ${environName}`,
          laneLabel: formatOperativeLaneLabel(op.lane),
          wounds: op.wounds,
          detectionLabel: op.detected ? "Detected" : "Undetected",
          healingReadinessLabel,
        });
      }
    }

    planetRows.push({
      planetId: planet.id,
      planetName,
      controlStateLabel: formatControlState(planet.controlState),
      actualControllerLabel: formatControllerLabel(planet.actualController),
      loyaltyLabel: formatLoyaltyLevel(planet.loyalty),
      pdbLabel: `Level ${planet.pdbLevel} (${planet.pdbStatus.toUpperCase()})`,
      coupMarker: planet.coupMarker,
      popularSurgeLabel:
        planet.popularSurgeEnvironId !== null
          ? `Active (${environDefById.get(planet.popularSurgeEnvironId)?.name ?? planet.popularSurgeEnvironId})`
          : "Inactive",
      totalMilitaryUnits: planetMilitary,
      totalOperatives: planetOperatives,
    });
  }

  return {
    systemName: catalog.systems.map(s => s.name).join(", ") || "Star System",
    groups: buildEntityGroups(observed, catalog, planetRows, environRows),
    viewerRole: observed.viewerRole,
    turn: observed.turn,
    phase: observed.phase,
    planets: planetRows,
    environs: environRows,
    operatives: operativeRows,
  };
}

function buildEntityGroups(view: ObservedState, catalog: PublicCatalog,
  planets: ListViewPlanetRow[], environs: ListViewEnvironRow[]): Groups {
  const groups = Object.fromEntries(LIST_GROUPS.map(name => [name, [] as ListEntityRow[]])) as Groups;
  const slice = provinceObservation(view);
  const inactive = new Set(slice.inoperativePossessionIds);
  const planetName = (id: string) => planets.find(p => p.planetId === id)?.planetName ?? id;
  const unitName = (id: string) => catalog.units.find(t => t.id === id)?.name ?? id;
  const equipment = groups["Possessions & Transports"];
  const seenShips = new Set<string>();
  function ship(id: string, location: LocationKey, damaged?: boolean) {
    if (seenShips.has(id)) return;
    seenShips.add(id);
    equipment.push({ id, location, label: catalog.transports.find(t => t.id === id)?.name ?? id,
      ...(damaged && { status: "Damaged" }) });
  }
  function actor(op: ObservedOperative, location: LocationKey) {
    groups.Characters.push({ id: op.id, label: resolveCharacterDef(catalog, op)?.name ?? op.id,
      location, status: formatOperativeLaneLabel(op.lane) });
    if (op.transportId) ship(op.transportId, location, op.transportDamaged);
    for (const id of op.ownedPossessionIds ?? []) equipment.push({
      id, location, label: catalog.possessions.find(p => p.id === id)?.name ?? id,
      ...(inactive.has(id) && { status: "Inoperative" }),
    });
  }
  function stack(area: Pick<ObservedEnviron, "operatives" | "military"> & Partial<Pick<ObservedEnviron, "missionGroups">>,
    location: LocationKey) {
    for (const op of area.operatives) actor(op, location);
    for (const unit of area.military) {
      groups["Military Units"].push(unit.kind === "concealed_stack"
        ? { id: `${unit.environId}:${unit.role}`, label: `${unit.count} concealed`, status: "Concealed", location }
        : { id: unit.unitId, templateId: unit.templateId, location, status: unit.status ?? "On map",
          label: `${unitName(unit.templateId)} (${unit.environCombat}-${unit.spaceCombat ?? 0})` });
    }
    for (const group of area.missionGroups ?? []) groups["Missions & Camps"].push({
      id: group.id, location, label: `${group.missionCode} · ${group.accumulatedLetters} letters`,
      ...(group.aborted && { status: "Aborted" }),
    });
  }
  for (const sys of catalog.systems) {
    groups["Star Systems"].push({ id: sys.id, label: sys.name, location: { kind: "system", systemId: sys.id } });
    for (const route of sys.offMapEntryRoutes ?? []) {
      if (route.role && route.role !== view.viewerRole) continue;
      groups["Jump Lanes & Hazards"].push({ id: route.routeId,
        location: { kind: "lane", fromSystemId: route.externalSystemId, toSystemId: route.entrySystemId },
        label: `Entry to ${sys.name} · Distance ${route.entryJumpDistance} · Hazard ${route.entryHazardModifier ?? 0}` });
    }
    for (const route of sys.spaceRoutes ?? []) {
      const to = catalog.systems.find(s => s.id === route.toSystemId);
      groups["Jump Lanes & Hazards"].push({ id: sys.id + ":" + route.toSystemId,
        location: { kind: "lane", fromSystemId: sys.id, toSystemId: route.toSystemId },
        label: `${sys.name} → ${to?.name ?? route.toSystemId} · Distance ${route.jumpDistance} · Hazard ${route.hazardModifier ?? 0}` });
    }
  }
  for (const p of view.planets ?? []) {
    groups.Planets.push({ id: p.id, label: planetName(p.id), location: { kind: "planet", planetId: p.id } });
    for (const env of p.environs) {
      const location = { kind: "environ" as const, environId: env.id };
      groups.Environs.push({ id: env.id, label: environs.find(e => e.environId === env.id)?.environName ?? env.id, location });
      stack(env, location);
      if (env.hasInsurgentCamp) groups["Missions & Camps"].push({ id: env.id, label: "Camp", location });
    }
  }
  for (const area of provinceStacks(view)) {
    const location: LocationKey = area.kind === "orbit" ? { kind: "orbit", planetId: area.id } :
      { kind: "drift", driftId: area.id };
    groups["Orbit Stacks"].push({ id: area.id, location,
      label: area.kind === "orbit" ? `${planetName(area.id)} orbit` : `Drift · ${area.id}` });
    stack(area.stack, location);
    for (const tr of area.stack.transports ?? []) {
      const id = tr.id;
      if (id) ship(id, location, tr.damaged);
    }
  }
  const roster = personalOffMapRoster(view);
  const offMap = { kind: "off_map" as const, role: view.viewerRole };
  for (const id of roster?.operativeIds ?? []) {
    const op = roster?.operatives?.find(o => o.id === id && o.role === view.viewerRole);
    if (op) actor(op, offMap);
    else groups.Characters.push({ id, label: resolveCharacterDef(catalog, { id })?.name ?? id, location: offMap });
  }
  for (const id of roster?.transportIds ?? []) ship(id, offMap);
  const withheld = slice.withheldUnits ?? [];
  for (const u of [...withheld].sort((a,b) => a.creationRank - b.creationRank)) {
    groups["Military Units"].push({ id: u.unitId, label: unitName(u.templateId), status: "Withheld",
      originEnvironId: u.originEnvironId, templateId: u.templateId, releaseOrder: u.creationRank,
      location: u.originEnvironId ? { kind: "environ", environId: u.originEnvironId } : { kind: "off_map", role: u.role } });
  }
  const hq = slice.hq;
  if (hq && hq.mode !== "disabled" && hq.role === view.viewerRole) {
    const id = hq.role === "insurgent" ? hq.locationEnvironId :
      hq.mode === "fixed_baseline" ? hq.disclosedLocationEnvironId : null;
    if (id) groups["HQ Pins & Pings"].push({ id, label: "HQ", location: { kind: "environ", environId: id } });
    for (const planetId of hq.excludedPlanetIds ?? []) groups["HQ Pins & Pings"].push({
      id: "excluded:" + planetId, label: planetName(planetId), status: "Excluded",
      location: { kind: "planet", planetId },
    });
    for (const fact of hq.immutableFacts ?? []) groups["HQ Pins & Pings"].push({
      id: fact.id, label: fact.text, location: fact.environId ? { kind: "environ", environId: fact.environId } :
        fact.planetId ? { kind: "planet", planetId: fact.planetId } : offMap,
    });
  }
  return groups;
}
