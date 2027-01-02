import type { Role } from "../ids.js";
import type { StarSystemBoardState } from "../state.js";
import { projectMilitaryEntries, type MilitaryProjectionOptions } from "./military.js";
import { projectEnvironMissionGroups } from "./missions.js";
import { projectEnvironOperatives } from "./operatives.js";

type ByRole<T> = Readonly<Record<Role, T>>;
type IdMap<T> = Readonly<Record<string, T>>;

interface OrbitInput {
  readonly uninterceptedIdsByRole?: ByRole<readonly string[]>;
  readonly pdbTemporarilySuppressed?: boolean;
  readonly interceptionStack?: {
    readonly attackerRole: Role;
    readonly committedByRole: ByRole<readonly string[]>;
    readonly battleResolved?: boolean;
  } | null;
}

interface DriftInput {
  readonly driftSystemId: string;
  readonly originSystemId: string;
  readonly severity: "minor" | "deep";
  readonly enteredPlayerTurnOrdinal: number;
  readonly memberUnitIds: readonly string[];
  readonly operativeIds: readonly string[];
  readonly transportIds: readonly string[];
  readonly transportId?: string;
}

interface HqFact {
  readonly id: string;
  readonly kind: string;
  readonly turn: number;
  readonly playerTurnOrdinal: number;
  readonly text: string;
  readonly planetId?: string;
  readonly environId?: string;
  readonly publicSearchStrength?: number;
}

interface TransitInput {
  readonly originEnvironId: string;
  readonly originPlanetId: string;
  readonly destinationEnvironId: string;
  readonly destinationPlanetId: string;
  readonly pilotId: string;
  readonly transportId: string;
  readonly initiationTurn: number;
  readonly initiationPlayerTurnOrdinal: number;
  readonly departureDetected: boolean;
  readonly previouslyRevealed: boolean;
  readonly courierDamagedOnDeparture: boolean;
  readonly interruptedPendingCheckpoint?: boolean;
  readonly courierAlreadyDetected: boolean;
  readonly courierEvasion: number;
  readonly courierNav: number;
  readonly courierTransportOffense: number;
  readonly courierTransportShields: number;
  readonly attemptBreakOffOnDeparture?: boolean;
  readonly attemptBreakOffOnArrival?: boolean;
}

interface HqInput {
  readonly mode: "disabled" | "fixed_baseline" | "relocatable_extension";
  readonly locationEnvironId: string | null;
  readonly locationPlanetId: string | null;
  readonly destroyed: boolean;
  readonly hqRevealed: boolean;
  readonly inTransit: TransitInput | null;
  readonly cooldownRemainingPlayerTurns: number;
  readonly insurgentPrivateBalance?: number;
  readonly excludedPlanetIds: readonly string[];
  readonly hegemonyImmutableFacts: readonly HqFact[];
  readonly nextFactSeq: number;
}

interface SovereignInput {
  readonly status: "unsummoned" | "summoned" | "assassinated" | "removed";
  readonly controller: Role | null;
  readonly location: { kind: "environ"; environId: string } | { kind: "orbit"; planetId: string };
  readonly currentMilitaryUnitId?: string | null;
  readonly orbitalStackKind?: "unintercepted" | "interception" | null;
  readonly movedThisTurn: boolean;
  readonly performedActiveActionThisTurn: boolean;
  readonly wounds: number;
  readonly detected: boolean;
}

interface EconomyInput {
  readonly forcePointsByRole: ByRole<number>;
  readonly currentTurnAccrualByRole?: ByRole<number>;
  readonly unitPoolRemaining?: IdMap<number>;
  readonly purchasedCaps?: Partial<ByRole<IdMap<number>>>;
  readonly pdbUpgradesThisTurn?: IdMap<{ placedUp: boolean; levelsRaised: number; fpSpent: number }>;
}

/** Structural contract for the host-owned slice. No rule implementation is needed here. */
export interface ProvinceProjectionInput {
  readonly orbits?: IdMap<OrbitInput>;
  readonly driftStacks?: IdMap<DriftInput>;
  readonly sovereigns?: IdMap<SovereignInput>;
  readonly economy?: EconomyInput;
  readonly hq?: HqInput | { readonly mode: "disabled" };
}

export interface ProvinceProjectionOptions extends MilitaryProjectionOptions {
  readonly possessionCountsVisible?: boolean;
  /** Viewer-authorized pool snapshot, frozen during concealed purchasing. */
  readonly visibleUnitPoolRemaining?: IdMap<number>;
  /** Viewer-authorized FP map (redacts Insurgent FP under relocatable_extension and freezes in-window opposing FP). */
  readonly visibleForcePointsByRole?: Readonly<Partial<Record<Role, number>>>;
}

function projectHq(slice: ProvinceProjectionInput, role: Role, options: ProvinceProjectionOptions) {
  const hq = slice.hq;
  if (!hq || hq.mode === "disabled") return { mode: "disabled" } as const;
  const common = {
    destroyed: hq.destroyed,
    nextFactSeq: hq.nextFactSeq,
    excludedPlanetIds: [...hq.excludedPlanetIds],
    immutableFacts: hq.hegemonyImmutableFacts.map(({ id, kind, turn, playerTurnOrdinal, text,
      planetId, environId, publicSearchStrength }) => ({
      id, kind, turn, playerTurnOrdinal, text,
      ...(planetId !== undefined && { planetId }),
      ...(environId !== undefined && { environId }),
      ...(publicSearchStrength !== undefined && { publicSearchStrength }),
    })),
  };
  if (role === "hegemony") {
    const hqExists = !hq.destroyed;
    if (hq.mode === "fixed_baseline") return {
      ...common, role, mode: hq.mode, hqExists,
      disclosedLocationEnvironId: hq.hqRevealed ? hq.locationEnvironId : null,
    } as const;
    return { ...common, role, mode: hq.mode, hqExists } as const;
  }
  const transit = hq.inTransit;
  return {
    ...common, role, mode: hq.mode,
    locationEnvironId: hq.locationEnvironId,
    locationPlanetId: hq.locationPlanetId,
    hqRevealed: hq.hqRevealed,
    cooldownRemainingPlayerTurns: hq.cooldownRemainingPlayerTurns,
    privateBalance: slice.economy?.forcePointsByRole.insurgent ?? hq.insurgentPrivateBalance ?? null,
    inTransitDestinationPlanetId: transit?.destinationPlanetId ?? null,
    inTransitDetail: transit ? {
      ...transit,
      pilotId: options.aliasFn?.(transit.pilotId, "operative") ?? transit.pilotId,
      transportId: options.aliasFn?.(transit.transportId, "transport") ?? transit.transportId,
    } : null,
  } as const;
}

export interface ProjectedProvinceEconomy {
  readonly forcePointsByRole?: Readonly<Partial<Record<Role, number>>>;
  readonly currentTurnAccrualByRole?: Readonly<Partial<Record<Role, number>>>;
  readonly purchasedCaps?: Readonly<Partial<Record<Role, IdMap<number>>>>;
  readonly pdbUpgradesThisTurn?: IdMap<{ placedUp: boolean; levelsRaised: number; fpSpent: number }>;
  readonly unitPoolRemaining?: IdMap<number>;
}

function projectEconomy(
  economy: EconomyInput | undefined,
  role: Role,
  hqMode: "disabled" | "fixed_baseline" | "relocatable_extension",
  options: ProvinceProjectionOptions,
): ProjectedProvinceEconomy {
  if (!economy) return {};
  const caps = economy.purchasedCaps?.[role];
  const opponentRole: Role = role === "insurgent" ? "hegemony" : "insurgent";
  let forcePointsByRole: Partial<Record<Role, number>>;
  if (options.visibleForcePointsByRole !== undefined) {
    forcePointsByRole = { ...options.visibleForcePointsByRole };
  } else {
    forcePointsByRole = { [role]: economy.forcePointsByRole[role] };
    // Hegemony FP is public; Insurgent FP is redacted from Hegemony under relocatable_extension.
    if (role === "insurgent" || hqMode !== "relocatable_extension") {
      forcePointsByRole[opponentRole] = economy.forcePointsByRole[opponentRole];
    }
  }
  let unitPoolRemaining: Record<string, number>;
  if (options.visibleUnitPoolRemaining !== undefined) {
    unitPoolRemaining = { ...options.visibleUnitPoolRemaining };
  } else if (economy.unitPoolRemaining !== undefined) {
    unitPoolRemaining = {};
    for (const [tplId, count] of Object.entries(economy.unitPoolRemaining)) {
      const tpl = options.unitTemplatesById?.get(tplId);
      if (tpl !== undefined && tpl.role !== role && tpl.hiddenStrength) {
        continue;
      }
      unitPoolRemaining[tplId] = count;
    }
  } else {
    unitPoolRemaining = {};
  }
  return {
    forcePointsByRole,
    ...(economy.currentTurnAccrualByRole && { currentTurnAccrualByRole: { [role]: economy.currentTurnAccrualByRole[role] } }),
    ...(caps && { purchasedCaps: { [role]: { ...caps } } }),
    ...(economy.pdbUpgradesThisTurn && { pdbUpgradesThisTurn: Object.fromEntries(
      Object.entries(economy.pdbUpgradesThisTurn).map(([id, entry]) => [id, { ...entry }])) }),
    unitPoolRemaining,
  };
}

export function projectProvinceSlice(
  board: StarSystemBoardState, viewerRole: Role, options: ProvinceProjectionOptions = {},
) {
  if (!board.province) return undefined;
  const slice = board.province as typeof board.province & ProvinceProjectionInput;
  const { aliasFn } = options;
  const units = Object.values(board.units);
  const ops = Object.values(board.operatives);
  const transports = Object.values(board.transports);
  function projectStack(location: string, ids: ReadonlySet<string>, operativeIds: readonly string[],
    transportIds: readonly string[]) {
    const members = units.filter(u => ids.has(u.id) ||
      (u.status === "loaded_cargo" && u.carrierUnitId && ids.has(u.carrierUnitId)));
    const military = projectMilitaryEntries(members, location, viewerRole, { ...options, isProvince: true });
    return {
      military,
      operatives: projectEnvironOperatives(board, location, viewerRole,
        { ...options, operativeIds: new Set(operativeIds) }),
      transports: transportIds.flatMap(id => {
        const t = board.transports[id];
        if (!t || (t.zone !== "in_orbit" && t.zone !== "in_drift")) return [];
        const owner = t.ownerOperativeId;
        return [{
          transportId: aliasFn?.(id, "transport") ?? id, role: t.role, damaged: t.damaged,
          ownerOperativeId: owner === null ? null : aliasFn?.(owner, "operative") ?? owner,
          ...(t.role === viewerRole && t.currentMilitaryUnitId
            ? { currentMilitaryUnitId: aliasFn?.(t.currentMilitaryUnitId, "unit") ?? t.currentMilitaryUnitId }
            : {}),
        }];
      }),
    };
  }
  const planets = new Set([...Object.keys(board.planets), ...Object.keys(slice.orbits ?? {})]);
  const orbits = Object.fromEntries([...planets].map(planetId => {
    const box = slice.orbits?.[planetId];
    const interception = box?.interceptionStack;
    const committed = new Set(interception ? Object.values(interception.committedByRole).flat() : []);
    const orbitUnits = units.filter(u => u.status === "in_orbit" && u.planetId === planetId);
    const orbitOps = ops.filter(o => o.planetId === planetId && o.environId === null && !o.driftSystemId);
    const orbitTransports = transports.filter(t => t.zone === "in_orbit" && t.planetId === planetId);
    function stack(intercepted: boolean) {
      return projectStack(planetId,
        new Set(orbitUnits.filter(u => committed.has(u.id) === intercepted).map(u => u.id)),
        orbitOps.filter(o => (o.orbitalStackKind === "interception") === intercepted).map(o => o.id),
        orbitTransports.filter(t => (t.orbitalStackKind === "interception") === intercepted).map(t => t.id));
    }
    return [planetId, {
      ...stack(false),
      missionGroups: projectEnvironMissionGroups(board, planetId, viewerRole, { ...options, orbitPlanetId: planetId }),
      pdbTemporarilySuppressed: box?.pdbTemporarilySuppressed ?? false,
      interceptionStack: interception ? {
        attackerRole: interception.attackerRole, ...stack(true),
        ...(interception.battleResolved !== undefined && { battleResolved: interception.battleResolved }),
      } : null,
    }];
  }));
  const driftStacks = Object.fromEntries(Object.entries(slice.driftStacks ?? {}).map(([id, drift]) => {
    const handle = aliasFn?.(id, "drift") ?? id;
    return [handle, {
      driftSystemId: drift.driftSystemId, originSystemId: drift.originSystemId,
      severity: drift.severity, enteredPlayerTurnOrdinal: drift.enteredPlayerTurnOrdinal,
      ...projectStack(handle, new Set(drift.memberUnitIds), drift.operativeIds, drift.transportIds),
      ...(drift.transportId && { transportId: aliasFn?.(drift.transportId, "transport") ?? drift.transportId }),
    }];
  }));
  const sovereigns = Object.fromEntries(Object.entries(slice.sovereigns ?? {}).map(([id, s]) => {
    const attached = s.currentMilitaryUnitId;
    return [id, {
      status: s.status, controller: s.controller, location: { ...s.location },
      ...(s.orbitalStackKind !== undefined && { orbitalStackKind: s.orbitalStackKind }),
      ...(attached !== undefined && {
        currentMilitaryUnitId: attached && s.controller === viewerRole ? aliasFn?.(attached, "unit") ?? attached : null,
      }),
      movedThisTurn: s.movedThisTurn, performedActiveActionThisTurn: s.performedActiveActionThisTurn,
      wounds: s.wounds, detected: s.detected,
    }];
  }));
  const withheldUnits = units.filter(u => u.status === "withheld")
    .sort((a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0))
    .map((u, creationRank) => ({
      unitId: aliasFn?.(u.id, "unit") ?? u.id, templateId: u.templateId, role: u.role,
      originEnvironId: u.originEnvironId, creationRank,
      ...(u.environAffinity !== undefined && { environAffinity: u.environAffinity }),
    }));
  return {
    orbits, driftStacks, sovereigns, withheldUnits,
    economy: projectEconomy(slice.economy, viewerRole, slice.hq?.mode ?? "disabled", options),
    hq: projectHq(slice, viewerRole, options),
  };
}
