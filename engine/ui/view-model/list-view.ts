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

export interface StarSystemListViewModel {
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
  const system = catalog.systems[0];
  const planetNameById = new Map<string, string>();
  const environDefById = new Map<
    string,
    { readonly name: string; readonly environType: string; readonly size: number; readonly resourceRating: number; readonly coupRating: number }
  >();
  const characterNameById = new Map<string, string>();

  if (system !== undefined) {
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
  for (const ch of catalog.characters) {
    characterNameById.set(ch.id, ch.name);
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
          operativeName: characterNameById.get(op.id) ?? op.id,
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
    systemName: system?.name ?? "Star System",
    viewerRole: observed.viewerRole,
    turn: observed.turn,
    phase: observed.phase,
    planets: planetRows,
    environs: environRows,
    operatives: operativeRows,
  };
}
