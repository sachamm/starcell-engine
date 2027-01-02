import { resolveEffectiveUnitTemplate } from "../../core/unit-resolve.js";
import { resolveCharacterDef } from "../../core/character-resolve.js";
import type { ObservedOperative } from "../../core/projection/types.js";
import type { ObservedStateV2 } from "../../core/observation.js";
import type {
  GameAction,
  ObservedState,
  PublicCatalog,
  Role,
  VisiblePrompt,
} from "../../core/client.js";
import type { EnvironDef, PlanetDef } from "../../core/campaign.js";
import type { ObservedEnviron, ObservedPlanet } from "../../core/projection/types.js";

/**
 * Pure simulation-isolated starting deployment view-model (`setup.placeForces`).
 * Compiles strictly under `tsconfig.sim.json` (zero Preact, DOM, or Node globals).
 */

export interface StagedUnitEntry {
  readonly unitId: string;
  readonly templateId: string;
  readonly name: string;
  readonly environCombat: number;
  readonly mobile: boolean;
  readonly concealed: boolean;
  readonly environAffinity?: string;
  readonly counterIcon?: string;
  readonly description?: string;
}

export interface StagedOperativeEntry {
  readonly operativeId: string;
  readonly name: string;
  readonly lane: "mission_stack" | "in_transit";
  readonly transportId: string | null;
  readonly transportName?: string;
  readonly stats: {
    readonly combat: number;
    readonly endurance: number;
    readonly intelligence: number;
    readonly leadership: number;
    readonly diplomacy: number;
    readonly navigation: number;
  };
  readonly traits: readonly string[];
  readonly portrait?: string;
}

export interface DeploymentRoster {
  readonly role: Role;
  readonly entersFromSpace: boolean;
  readonly controlledPlanetIds: readonly string[];
  readonly eligibleEnvironIds: readonly string[];
  readonly units: readonly StagedUnitEntry[];
  readonly operatives: readonly StagedOperativeEntry[];
}

export type DeploymentTokenRef =
  | { readonly kind: "unit"; readonly id: string }
  | { readonly kind: "operative"; readonly id: string };

export interface DeploymentSnapshot {
  readonly unitAssignments: Readonly<Record<string, string>>;
  readonly operativeAssignments: Readonly<Record<string, string>>;
  readonly selectedToken: DeploymentTokenRef | null;
}

export interface DeploymentDraftState extends DeploymentSnapshot {
  readonly history: readonly DeploymentSnapshot[];
}

export interface DeploymentEnvironSummary {
  readonly environId: string;
  readonly planetId: string;
  readonly planetName: string;
  readonly environName: string;
  readonly environType: string;
  readonly actionSection: string;
  readonly size: number;
  readonly resourceRating: number;
  readonly coupRating: number | null;
  readonly eligible: boolean;
  readonly ineligibleReason: string | null;
  readonly existingFriendlyMil: number;
  readonly stagedUnitIds: readonly string[];
  readonly stagedUnitSp: number;
  readonly stagedOperativeIds: readonly string[];
  readonly totalMilCount: number;
  readonly milCap: number;
  readonly milRemaining: number;
  readonly canAcceptSelected: boolean;
  readonly rejectSelectedReason: string | null;
}

export interface DeploymentCommitState {
  readonly canCommit: boolean;
  readonly disabledReason: string | null;
  readonly placedUnits: number;
  readonly totalPlaceableUnits: number;
  readonly unplaceableUnitIds: readonly string[];
  readonly heldInReserveUnitIds: readonly string[];
  readonly placedOperatives: number;
  readonly totalPlaceableOperatives: number;
  readonly action: GameAction | null;
}

export interface AssignResult {
  readonly draft: DeploymentDraftState;
  readonly accepted: boolean;
  readonly reason?: string;
}

function compareOrdinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function indexCatalogDefs(catalog: PublicCatalog): {
  readonly planetDefById: Map<string, PlanetDef>;
  readonly envDefById: Map<string, EnvironDef>;
} {
  const planetDefById = new Map<string, PlanetDef>();
  const envDefById = new Map<string, EnvironDef>();
  for (const sys of catalog.systems) {
    for (const p of sys.planets) {
      planetDefById.set(p.id, p);
      for (const e of p.environs) {
        envDefById.set(e.id, e);
      }
    }
  }
  return { planetDefById, envDefById };
}

function countExistingFriendlyMil(env: ObservedEnviron, role: Role): number {
  let count = 0;
  for (const entry of env.military) {
    if (entry.role === role) {
      count += entry.kind === "concealed_stack" ? entry.count : 1;
    }
  }
  return count;
}

function takeSnapshot(draft: DeploymentDraftState): DeploymentSnapshot {
  return {
    unitAssignments: { ...draft.unitAssignments },
    operativeAssignments: { ...draft.operativeAssignments },
    selectedToken: draft.selectedToken === null ? null : { ...draft.selectedToken },
  };
}

/**
 * Returns true strictly when a live `setup.placeForces` prompt carries viewer-only
 * staging metadata (`stagingUnits` or `stagingOperatives`), keeping legacy fixtures untouched.
 */
export function isInteractiveDeploymentPrompt(prompt: VisiblePrompt | null): prompt is VisiblePrompt {
  if (prompt === null || prompt.kind !== "setup.placeForces") {
    return false;
  }
  return (
    Array.isArray(prompt.context["stagingUnits"]) ||
    Array.isArray(prompt.context["stagingOperatives"])
  );
}

/**
 * Extracts the deciding seat's starting deployment roster from its private `VisiblePrompt`
 * enriched purely with public `PublicCatalog` metadata.
 */
export function extractDeploymentRoster(
  observed: ObservedState,
  prompt: VisiblePrompt,
  catalog: PublicCatalog,
): DeploymentRoster {
  const ctx = prompt.context;
  const role: Role = prompt.role;

  const provinceInsurgent = catalog.ruleset.tier === "province" && role === "insurgent";
  const setup = observed.phase.startsWith("setup");
  const controlled = (observed.planets ?? []).filter(p =>
    p.controlState === "insurgent_controlled" || p.controlState === "rebellion");
  const designated = catalog.provinceSetup?.insurgentStartsOffMap === false &&
    catalog.provinceSetup.insurgentZeroControlledStartPolicy === "designated_planets"
    ? catalog.provinceSetup.startingInsurgentDeploymentPlanetIds ?? [] : [];
  const controlledPlanetIds = provinceInsurgent && setup
    ? (controlled.length ? controlled.map(p => p.id) : [...designated]).sort(compareOrdinal)
    : Array.isArray(ctx["controlledPlanetIds"])
    ? (ctx["controlledPlanetIds"].filter((x): x is string => typeof x === "string")).sort(compareOrdinal)
    : (observed.planets ?? [])
        .filter((p) => p.actualController === role)
        .map((p) => p.id)
        .sort(compareOrdinal);
  const controlledSet = new Set(controlledPlanetIds);

  const eligibleEnvironIds = provinceInsurgent && setup
    ? catalog.systems.flatMap(s => s.planets).filter(p => controlledSet.has(p.id))
        .flatMap(p => p.environs.map(e => e.id)).sort(compareOrdinal)
    : Array.isArray(ctx["eligibleEnvironIds"])
    ? (ctx["eligibleEnvironIds"].filter((x): x is string => typeof x === "string")).sort(compareOrdinal)
    : (observed.planets ?? [])
        .filter((p) => controlledSet.has(p.id))
        .flatMap((p) => p.environs.map((e) => e.id))
        .sort(compareOrdinal);

  const entersFromSpace = provinceInsurgent
    ? !setup || controlledPlanetIds.length === 0
    : typeof ctx["entersFromSpace"] === "boolean"
      ? ctx["entersFromSpace"]
      : controlledPlanetIds.length === 0;

  const unitTplById = new Map(catalog.units.map(u => [u.id, resolveEffectiveUnitTemplate(u, catalog.ruleset.tier)]));
  const trpById = new Map(catalog.transports.map((t) => [t.id, t]));

  const units: StagedUnitEntry[] = [];
  if (Array.isArray(ctx["stagingUnits"])) {
    for (const raw of ctx["stagingUnits"]) {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;
      const unitId = rec["unitId"];
      const templateId = rec["templateId"];
      const concealed = rec["concealed"];
      if (typeof unitId !== "string" || typeof templateId !== "string" || typeof concealed !== "boolean") {
        continue;
      }
      const tpl = unitTplById.get(templateId);
      const affinity = rec["environAffinity"] ?? rec["environType"] ?? tpl?.environAffinity;
      const counterIcon = tpl?.assetRefs?.counterIcon;
      units.push({
        unitId,
        templateId,
        name: tpl?.name ?? templateId,
        environCombat: tpl?.environCombat ?? 1,
        mobile: tpl?.mobile ?? false,
        concealed,
        ...(typeof affinity === "string" ? { environAffinity: affinity } : {}),
        ...(counterIcon !== undefined ? { counterIcon } : {}),
        ...(tpl?.description !== undefined ? { description: tpl.description } : {}),
      });
    }
  }
  units.sort((a, b) => compareOrdinal(a.unitId, b.unitId));
  // Give identical counters consistent call signs across the tray and map.
  const byName = new Map<string, StagedUnitEntry[]>();
  for (const unit of units) {
    const group = byName.get(unit.name) ?? [];
    group.push(unit);
    byName.set(unit.name, group);
  }
  const displayUnits = units.map((unit) => {
    const siblings = byName.get(unit.name)!;
    return siblings.length < 2 ? unit : { ...unit, name: `${unit.name} · ${siblings.indexOf(unit) + 1}` };
  });

  const operatives: StagedOperativeEntry[] = [];
  if (Array.isArray(ctx["stagingOperatives"])) {
    for (const raw of ctx["stagingOperatives"]) {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;
      const operativeId = rec["operativeId"];
      const lane = rec["lane"];
      const transportId = rec["transportId"];
      if (
        typeof operativeId !== "string" ||
        (lane !== "mission_stack" && lane !== "in_transit") ||
        (transportId !== null && typeof transportId !== "string")
      ) {
        continue;
      }
      const ch = resolveCharacterDef(catalog, { id: operativeId,
        ...(typeof rec["characterDefId"] === "string" && { characterDefId: rec["characterDefId"] }) });
      const trp = transportId !== null ? trpById.get(transportId) : undefined;
      const portrait = ch?.assetRefs?.portrait;
      operatives.push({
        operativeId,
        name: ch?.name ?? operativeId,
        lane,
        transportId,
        ...(trp !== undefined ? { transportName: trp.name } : {}),
        stats: {
          combat: ch?.combat ?? 0,
          endurance: ch?.endurance ?? 0,
          intelligence: ch?.intelligence ?? 0,
          leadership: ch?.leadership ?? 0,
          diplomacy: ch?.diplomacy ?? 0,
          navigation: ch?.navigation ?? 0,
        },
        traits: ch?.traits?.map((t) => t.label) ?? [],
        ...(portrait !== undefined ? { portrait } : {}),
      });
    }
  }
  operatives.sort((a, b) => compareOrdinal(a.operativeId, b.operativeId));

  return {
    role,
    entersFromSpace,
    controlledPlanetIds,
    eligibleEnvironIds,
    units: displayUnits,
    operatives,
  };
}

/**
 * The initial observation can contain provisional operative locations.
 * During setup the draft displays those pieces, so the underlying board
 * must not count the same operatives a second time.
 */
export function deploymentMapState(observed: ObservedState, roster?: DeploymentRoster): ObservedState {
  if (!roster || !observed.planets || roster.operatives.length === 0) return observed;
  const staged = new Set(roster.operatives.map((op) => op.operativeId));
  return {
    ...observed,
    planets: observed.planets.map((planet) => ({
      ...planet,
      environs: planet.environs.map((env) => ({
        ...env,
        operatives: env.operatives.filter((op) => op.role !== roster.role || !staged.has(op.id)),
      })),
    })),
  };
}

/**
 * Returns eligible environ IDs on controlled planets that satisfy a unit's terrain affinity.
 */
export function findCompatibleEnvironsForUnit(
  unit: StagedUnitEntry,
  roster: DeploymentRoster,
  catalog: PublicCatalog,
): readonly string[] {
  const { envDefById } = indexCatalogDefs(catalog);
  return roster.eligibleEnvironIds.filter((eid) => {
    if (unit.environAffinity === undefined) {
      return true;
    }
    const envDef = envDefById.get(eid);
    return envDef !== undefined && envDef.environType === unit.environAffinity;
  });
}

function listUnplaceableUnitIds(
  roster: DeploymentRoster,
  catalog: PublicCatalog,
): ReadonlySet<string> {
  if (roster.entersFromSpace) {
    return new Set(roster.units.map((u) => u.unitId));
  }
  const out = new Set<string>();
  for (const u of roster.units) {
    if (findCompatibleEnvironsForUnit(u, roster, catalog).length === 0) {
      out.add(u.unitId);
    }
  }
  return out;
}

function findObservedEnvironById(
  observed: ObservedState,
  environId: string,
): ObservedEnviron | undefined {
  for (const p of observed.planets ?? []) {
    const hit = p.environs.find((e) => e.id === environId);
    if (hit !== undefined) {
      return hit;
    }
  }
  return undefined;
}

function hasOpenSlotForUnit(
  unit: StagedUnitEntry,
  roster: DeploymentRoster,
  catalog: PublicCatalog,
  unitAssignments: Readonly<Record<string, string>>,
  observed?: ObservedState,
): boolean {
  const compatible = findCompatibleEnvironsForUnit(unit, roster, catalog);
  if (compatible.length === 0) {
    return false;
  }
  if (observed === undefined) {
    return true;
  }
  const { envDefById } = indexCatalogDefs(catalog);
  for (const eid of compatible) {
    const obsEnv = findObservedEnvironById(observed, eid);
    const existing = obsEnv !== undefined ? countExistingFriendlyMil(obsEnv, roster.role) : 0;
    const staged = Object.values(unitAssignments).filter((v) => v === eid).length;
    const cap = envDefById.get(eid)?.size ?? 2;
    if (existing + staged < cap) {
      return true;
    }
  }
  return false;
}

function selectNextUnplacedToken(
  roster: DeploymentRoster,
  unitAssignments: Readonly<Record<string, string>>,
  operativeAssignments: Readonly<Record<string, string>>,
  catalog?: PublicCatalog,
  observed?: ObservedState,
): DeploymentTokenRef | null {
  if (roster.entersFromSpace) {
    return null;
  }
  const unplaceable = catalog !== undefined ? listUnplaceableUnitIds(roster, catalog) : new Set<string>();
  for (const u of roster.units) {
    if (unplaceable.has(u.unitId) || unitAssignments[u.unitId] !== undefined) {
      continue;
    }
    if (
      catalog === undefined ||
      hasOpenSlotForUnit(u, roster, catalog, unitAssignments, observed)
    ) {
      return { kind: "unit", id: u.unitId };
    }
  }
  for (const op of roster.operatives) {
    if (op.lane === "mission_stack" && operativeAssignments[op.operativeId] === undefined) {
      return { kind: "operative", id: op.operativeId };
    }
  }
  return null;
}

export function createInitialDeploymentDraft(
  roster: DeploymentRoster,
  catalog?: PublicCatalog,
  observed?: ObservedState,
): DeploymentDraftState {
  return {
    selectedToken: selectNextUnplacedToken(roster, {}, {}, catalog, observed),
    unitAssignments: {},
    operativeAssignments: {},
    history: [],
  };
}

/** Shared by the map, list and roster, including previews for an unselected drag source. */
export function unitPlacementBlock(
  unit: StagedUnitEntry,
  target: Pick<DeploymentEnvironSummary, "environType" | "totalMilCount" | "milCap" | "stagedUnitIds">,
): string | null {
  if (unit.environAffinity !== undefined && unit.environAffinity !== target.environType) {
    return `Requires ${unit.environAffinity}`;
  }
  if (!target.stagedUnitIds.includes(unit.unitId) && target.totalMilCount >= target.milCap) {
    return `Full ${target.totalMilCount}/${target.milCap} MIL`;
  }
  return null;
}

/**
 * Evaluates every environ on the board with live military stacking (`used / size`)
 * and unlimited operative staging counts, plus per-environ compatibility for the active selection.
 */
export function evaluateDeploymentEnvirons(
  observed: ObservedState,
  catalog: PublicCatalog,
  roster: DeploymentRoster,
  draft: DeploymentDraftState,
): {
  readonly list: readonly DeploymentEnvironSummary[];
  readonly byId: Readonly<Record<string, DeploymentEnvironSummary>>;
} {
  const { planetDefById, envDefById } = indexCatalogDefs(catalog);
  const eligibleSet = new Set(roster.eligibleEnvironIds);
  const unitById = new Map(roster.units.map((u) => [u.unitId, u]));
  const selectedUnit =
    draft.selectedToken?.kind === "unit" ? unitById.get(draft.selectedToken.id) : undefined;
  const selectedOp =
    draft.selectedToken?.kind === "operative"
      ? roster.operatives.find((o) => o.operativeId === draft.selectedToken!.id)
      : undefined;

  const stagedUnitsByEnv = new Map<string, string[]>();
  const stagedSpByEnv = new Map<string, number>();
  for (const [uid, eid] of Object.entries(draft.unitAssignments)) {
    const arr = stagedUnitsByEnv.get(eid) ?? [];
    arr.push(uid);
    stagedUnitsByEnv.set(eid, arr);
    const sp = unitById.get(uid)?.environCombat ?? 0;
    stagedSpByEnv.set(eid, (stagedSpByEnv.get(eid) ?? 0) + sp);
  }

  const stagedOpsByEnv = new Map<string, string[]>();
  for (const [oid, eid] of Object.entries(draft.operativeAssignments)) {
    const arr = stagedOpsByEnv.get(eid) ?? [];
    arr.push(oid);
    stagedOpsByEnv.set(eid, arr);
  }

  const list: DeploymentEnvironSummary[] = [];
  const byId: Record<string, DeploymentEnvironSummary> = {};

  for (const planet of observed.planets ?? []) {
    const pDef = planetDefById.get(planet.id);
    for (const env of planet.environs) {
      const eDef = envDefById.get(env.id);
      const size = eDef?.size ?? 2;
      const environType = eDef?.environType ?? "urban";
      const actionSection = eDef?.actionSection ?? "urban";
      const resourceRating = eDef?.resourceRating ?? 1;
      const coupRating = eDef?.coupRating ?? null;
      const environName = eDef?.name ?? env.id;
      const planetName = pDef?.name ?? planet.id;

      const eligible = !roster.entersFromSpace && eligibleSet.has(env.id);
      const ineligibleReason = roster.entersFromSpace
        ? "Orbital staging — enter from space on Turn 1"
        : !eligible
          ? `Uncontrolled world (${planetName})`
          : null;

      const existingFriendlyMil = countExistingFriendlyMil(env, roster.role);
      const stagedUnitIds = (stagedUnitsByEnv.get(env.id) ?? []).sort(compareOrdinal);
      const stagedUnitSp = stagedSpByEnv.get(env.id) ?? 0;
      const stagedOperativeIds = (stagedOpsByEnv.get(env.id) ?? []).sort(compareOrdinal);
      const totalMilCount = existingFriendlyMil + stagedUnitIds.length;
      const milRemaining = Math.max(0, size - totalMilCount);

      let canAcceptSelected = false;
      let rejectSelectedReason: string | null = null;

      if (!eligible) {
        canAcceptSelected = false;
        rejectSelectedReason = ineligibleReason;
      } else if (selectedUnit !== undefined) {
        rejectSelectedReason = unitPlacementBlock(selectedUnit, {
          environType, totalMilCount, milCap: size, stagedUnitIds,
        });
        canAcceptSelected = rejectSelectedReason === null;
      } else if (selectedOp !== undefined) {
        // Operatives have NO environ stacking cap!
        canAcceptSelected = selectedOp.lane === "mission_stack";
        if (!canAcceptSelected) {
          rejectSelectedReason = "Enters from space on Turn 1";
        }
      } else {
        canAcceptSelected = false;
        rejectSelectedReason = null;
      }

      const summary: DeploymentEnvironSummary = {
        environId: env.id,
        planetId: planet.id,
        planetName,
        environName,
        environType,
        actionSection,
        size,
        resourceRating,
        coupRating,
        eligible,
        ineligibleReason,
        existingFriendlyMil,
        stagedUnitIds,
        stagedUnitSp,
        stagedOperativeIds,
        totalMilCount,
        milCap: size,
        milRemaining,
        canAcceptSelected,
        rejectSelectedReason,
      };
      list.push(summary);
      byId[env.id] = summary;
    }
  }

  return { list, byId };
}

export function assignTokenToEnviron(
  draft: DeploymentDraftState,
  roster: DeploymentRoster,
  observed: ObservedState,
  catalog: PublicCatalog,
  token: DeploymentTokenRef,
  environId: string,
): AssignResult {
  if (roster.entersFromSpace) {
    return {
      draft,
      accepted: false,
      reason: "Operatives enter from space on Turn 1 because no planets are controlled.",
    };
  }
  const eligibleSet = new Set(roster.eligibleEnvironIds);
  if (!eligibleSet.has(environId)) {
    return {
      draft,
      accepted: false,
      reason: "Cannot deploy onto an uncontrolled planet.",
    };
  }

  const { envDefById } = indexCatalogDefs(catalog);
  const envDef = envDefById.get(environId);
  if (token.kind === "unit") {
    const unit = roster.units.find((u) => u.unitId === token.id);
    if (unit === undefined) {
      return { draft, accepted: false, reason: "Unknown staging unit." };
    }
    if (
      unit.environAffinity !== undefined &&
      envDef !== undefined &&
      unit.environAffinity !== envDef.environType
    ) {
      return {
        draft,
        accepted: false,
        reason: `${unit.name} requires a ${unit.environAffinity} environ.`,
      };
    }
    if (draft.unitAssignments[token.id] === environId) {
      return { draft, accepted: true };
    }
    let observedEnv: ObservedEnviron | undefined;
    for (const p of observed.planets ?? []) {
      const hit = p.environs.find((e) => e.id === environId);
      if (hit !== undefined) {
        observedEnv = hit;
        break;
      }
    }
    const existingFriendly = observedEnv ? countExistingFriendlyMil(observedEnv, roster.role) : 0;
    const stagedHere = Object.values(draft.unitAssignments).filter((eid) => eid === environId).length;
    const cap = envDef?.size ?? 2;
    if (existingFriendly + stagedHere >= cap) {
      return {
        draft,
        accepted: false,
        reason: `${envDef?.name ?? environId} is at its military stacking cap (${cap}/${cap}).`,
      };
    }

    const nextUnits = { ...draft.unitAssignments, [token.id]: environId };
    const nextOps = { ...draft.operativeAssignments };
    return {
      draft: {
        unitAssignments: nextUnits,
        operativeAssignments: nextOps,
        selectedToken: selectNextUnplacedToken(roster, nextUnits, nextOps, catalog, observed),
        history: [...draft.history, takeSnapshot(draft)],
      },
      accepted: true,
    };
  }

  const op = roster.operatives.find((o) => o.operativeId === token.id);
  if (op === undefined || op.lane !== "mission_stack") {
    return {
      draft,
      accepted: false,
      reason: "This operative is not eligible for on-map starting placement.",
    };
  }
  if (draft.operativeAssignments[token.id] === environId) {
    return { draft, accepted: true };
  }
  // Operatives have NO environ stacking cap!
  const nextUnits = { ...draft.unitAssignments };
  const nextOps = { ...draft.operativeAssignments, [token.id]: environId };
  return {
    draft: {
      unitAssignments: nextUnits,
      operativeAssignments: nextOps,
      selectedToken: selectNextUnplacedToken(roster, nextUnits, nextOps, catalog, observed),
      history: [...draft.history, takeSnapshot(draft)],
    },
    accepted: true,
  };
}

export function unassignToken(
  draft: DeploymentDraftState,
  token: DeploymentTokenRef,
): DeploymentDraftState {
  if (token.kind === "unit") {
    if (draft.unitAssignments[token.id] === undefined) {
      return { ...draft, selectedToken: token };
    }
    const nextUnits = { ...draft.unitAssignments };
    delete nextUnits[token.id];
    return {
      unitAssignments: nextUnits,
      operativeAssignments: { ...draft.operativeAssignments },
      selectedToken: token,
      history: [...draft.history, takeSnapshot(draft)],
    };
  }
  if (draft.operativeAssignments[token.id] === undefined) {
    return { ...draft, selectedToken: token };
  }
  const nextOps = { ...draft.operativeAssignments };
  delete nextOps[token.id];
  return {
    unitAssignments: { ...draft.unitAssignments },
    operativeAssignments: nextOps,
    selectedToken: token,
    history: [...draft.history, takeSnapshot(draft)],
  };
}

export function undoDeploymentStep(draft: DeploymentDraftState): DeploymentDraftState {
  if (draft.history.length === 0) {
    return draft;
  }
  const prev = draft.history[draft.history.length - 1]!;
  return {
    unitAssignments: { ...prev.unitAssignments },
    operativeAssignments: { ...prev.operativeAssignments },
    selectedToken: prev.selectedToken === null ? null : { ...prev.selectedToken },
    history: draft.history.slice(0, -1),
  };
}

export function clearDeploymentDraft(
  draft: DeploymentDraftState,
  roster: DeploymentRoster,
  catalog?: PublicCatalog,
  observed?: ObservedState,
): DeploymentDraftState {
  if (
    Object.keys(draft.unitAssignments).length === 0 &&
    Object.keys(draft.operativeAssignments).length === 0
  ) {
    return draft;
  }
  return {
    unitAssignments: {},
    operativeAssignments: {},
    selectedToken: selectNextUnplacedToken(roster, {}, {}, catalog, observed),
    history: [...draft.history, takeSnapshot(draft)],
  };
}

export function resetDeploymentDraft(
  roster: DeploymentRoster,
  catalog?: PublicCatalog,
  observed?: ObservedState,
): DeploymentDraftState {
  return createInitialDeploymentDraft(roster, catalog, observed);
}

/**
 * Fill remaining slots, preserving the player's placements. Spread garrisons
 * across controlled planets before stacking further.
 */
export function autoDeployForces(
  observed: ObservedState,
  catalog: PublicCatalog,
  roster: DeploymentRoster,
  draft: DeploymentDraftState,
): DeploymentDraftState {
  if (roster.entersFromSpace) {
    return draft;
  }
  const { envDefById } = indexCatalogDefs(catalog);
  const planetById = new Map<string, ObservedPlanet>((observed.planets ?? []).map((p) => [p.id, p]));
  const eligibleSet = new Set(roster.eligibleEnvironIds);

  const scoredEnvirons: {
    readonly environId: string;
    readonly planetId: string;
    readonly environType: string;
    readonly size: number;
    readonly score: number;
    readonly existingFriendly: number;
  }[] = [];

  for (const planet of observed.planets ?? []) {
    for (const env of planet.environs) {
      if (!eligibleSet.has(env.id)) continue;
      const eDef = envDefById.get(env.id);
      const size = eDef?.size ?? 2;
      const resourceRating = eDef?.resourceRating ?? 1;
      const coupRating = eDef?.coupRating ?? 0;
      const loyalty = planet.loyalty ?? 0;
      const score =
        size * 5 +
        resourceRating * 2 +
        (roster.role === "hegemony" ? (2 - loyalty) * 4 : coupRating * 3);
      scoredEnvirons.push({
        environId: env.id,
        planetId: planet.id,
        environType: eDef?.environType ?? "urban",
        size,
        score,
        existingFriendly: countExistingFriendlyMil(env, roster.role),
      });
    }
  }

  scoredEnvirons.sort(
    (a, b) => b.score - a.score || compareOrdinal(a.environId, b.environId),
  );

  // Build spread-first priority order: best environ per distinct controlled planet first
  const assigned = Object.values(draft.unitAssignments);
  const seenPlanets = new Set(
    scoredEnvirons.filter((e) => assigned.includes(e.environId)).map((e) => e.planetId),
  );
  const primaryPerPlanet = scoredEnvirons.filter((e) => {
    if (seenPlanets.has(e.planetId)) return false;
    seenPlanets.add(e.planetId);
    return true;
  });
  const primaryIds = new Set(primaryPerPlanet.map((e) => e.environId));
  const deployOrder = [
    ...primaryPerPlanet,
    ...scoredEnvirons.filter((e) => !primaryIds.has(e.environId)),
  ];

  const milUsed = new Map<string, number>();
  for (const e of scoredEnvirons) {
    milUsed.set(e.environId, e.existingFriendly + assigned.filter((id) => id === e.environId).length);
  }

  const nextUnits: Record<string, string> = { ...draft.unitAssignments };
  // Place terrain-constrained units first, then higher SP units, then ordinal ID
  const orderedUnits = [...roster.units].sort((a, b) => {
    const aConstrained = a.environAffinity !== undefined ? 0 : 1;
    const bConstrained = b.environAffinity !== undefined ? 0 : 1;
    return (
      aConstrained - bConstrained ||
      b.environCombat - a.environCombat ||
      compareOrdinal(a.unitId, b.unitId)
    );
  });

  // Round-robin spread across controlled planets first when compatible
  let roundRobinCursor = 0;
  for (const unit of orderedUnits) {
    if (nextUnits[unit.unitId] !== undefined) continue;
    const compatible = deployOrder.filter(
      (e) =>
        (unit.environAffinity === undefined || e.environType === unit.environAffinity) &&
        (milUsed.get(e.environId) ?? 0) < e.size,
    );
    if (compatible.length === 0) {
      continue;
    }
    const chosen =
      unit.environAffinity !== undefined
        ? compatible[0]!
        : compatible[roundRobinCursor % compatible.length] ?? compatible[0]!;
    nextUnits[unit.unitId] = chosen.environId;
    milUsed.set(chosen.environId, (milUsed.get(chosen.environId) ?? 0) + 1);
    if (unit.environAffinity === undefined) {
      roundRobinCursor += 1;
    }
  }

  const nextOps: Record<string, string> = { ...draft.operativeAssignments };
  const bestOpEnv = scoredEnvirons[0]?.environId;
  if (bestOpEnv !== undefined && planetById.size > 0) {
    for (const op of roster.operatives) {
      if (op.lane === "mission_stack" && nextOps[op.operativeId] === undefined) {
        nextOps[op.operativeId] = bestOpEnv;
      }
    }
  }

  return {
    unitAssignments: nextUnits,
    operativeAssignments: nextOps,
    selectedToken: selectNextUnplacedToken(roster, nextUnits, nextOps, catalog, observed),
    history: [...draft.history, takeSnapshot(draft)],
  };
}

/**
 * Computes commit readiness and constructs the authoritative `setup.placeForces` action payload.
 * Unplaced units with zero compatible environs OR whose compatible environs are already at
 * their military stacking cap are held in reserve so commit never deadlocks.
 */
export function buildDeploymentCommitState(
  roster: DeploymentRoster,
  draft: DeploymentDraftState,
  observed: ObservedState,
  catalog: PublicCatalog,
): DeploymentCommitState {
  if (roster.entersFromSpace) {
    const allUnits = roster.units.map((u) => u.unitId).sort(compareOrdinal);
    return {
      canCommit: true,
      disabledReason: null,
      placedUnits: 0,
      totalPlaceableUnits: 0,
      unplaceableUnitIds: allUnits,
      heldInReserveUnitIds: allUnits,
      placedOperatives: 0,
      totalPlaceableOperatives: 0,
      action: { kind: "setup.placeForces", payload: {} },
    };
  }

  const evalRes = evaluateDeploymentEnvirons(observed, catalog, roster, draft);
  const unplaceableSet = listUnplaceableUnitIds(roster, catalog);
  const heldInReserveSet = new Set<string>(unplaceableSet);
  const remainingUnitIds: string[] = [];

  for (const u of roster.units) {
    if (unplaceableSet.has(u.unitId)) {
      continue;
    }
    if (draft.unitAssignments[u.unitId] !== undefined) {
      continue;
    }
    const compatible = findCompatibleEnvironsForUnit(u, roster, catalog);
    const hasOpenSlot = compatible.some((eid) => {
      const s = evalRes.byId[eid];
      return s !== undefined && s.totalMilCount < s.milCap;
    });
    if (hasOpenSlot) {
      remainingUnitIds.push(u.unitId);
    } else {
      heldInReserveSet.add(u.unitId);
    }
  }

  const placedUnitEntries = roster.units.filter((u) => draft.unitAssignments[u.unitId] !== undefined);
  const placeableOps = roster.operatives.filter((o) => o.lane === "mission_stack");

  const placedUnits = placedUnitEntries.length;
  const totalPlaceableUnits = placedUnits + remainingUnitIds.length;
  const placedOperatives = placeableOps.filter(
    (o) => draft.operativeAssignments[o.operativeId] !== undefined,
  ).length;

  const remainingUnits = remainingUnitIds.length;
  const remainingOps = placeableOps.length - placedOperatives;

  if (remainingUnits > 0 || remainingOps > 0) {
    const parts: string[] = [];
    if (remainingUnits > 0) {
      parts.push(`${remainingUnits} military unit${remainingUnits === 1 ? "" : "s"}`);
    }
    if (remainingOps > 0) {
      parts.push(`${remainingOps} operative${remainingOps === 1 ? "" : "s"}`);
    }
    return {
      canCommit: false,
      disabledReason: `Assign remaining ${parts.join(" and ")} (or click Auto-Deploy).`,
      placedUnits,
      totalPlaceableUnits,
      unplaceableUnitIds: [...unplaceableSet].sort(compareOrdinal),
      heldInReserveUnitIds: [...heldInReserveSet].sort(compareOrdinal),
      placedOperatives,
      totalPlaceableOperatives: placeableOps.length,
      action: null,
    };
  }

  const unitPlacements = placedUnitEntries
    .map((u) => ({
      unitId: u.unitId,
      environId: draft.unitAssignments[u.unitId]!,
    }))
    .sort((a, b) => compareOrdinal(a.unitId, b.unitId));

  const operativePlacements = placeableOps
    .map((o) => ({
      operativeId: o.operativeId,
      environId: draft.operativeAssignments[o.operativeId]!,
    }))
    .sort((a, b) => compareOrdinal(a.operativeId, b.operativeId));

  const primaryOpEnv = operativePlacements[0]?.environId ?? unitPlacements[0]?.environId ?? null;

  return {
    canCommit: true,
    disabledReason: null,
    placedUnits,
    totalPlaceableUnits,
    unplaceableUnitIds: [...unplaceableSet].sort(compareOrdinal),
    heldInReserveUnitIds: [...heldInReserveSet].sort(compareOrdinal),
    placedOperatives,
    totalPlaceableOperatives: placeableOps.length,
    action: {
      kind: "setup.placeForces",
      payload: {
        unitPlacements,
        operativePlacements,
        ...(primaryOpEnv !== null
          ? { operativeEnvironId: primaryOpEnv, environId: primaryOpEnv }
          : {}),
      },
    },
  };
}

type ProvinceFields = Partial<Pick<ObservedStateV2, "orbits" | "driftStacks" | "withheldUnits" |
  "pendingOffMapRoster" | "hq" | "inoperativePossessionIds" | "sovereigns">>;

/** Seat projections may carry the Province slice directly or under province. */
export function provinceObservation(view: ObservedState): ProvinceFields {
  const projected = view as ObservedState & ProvinceFields & { province?: ProvinceFields };
  return projected.province ? { ...projected, ...projected.province } : projected;
}

export function provinceStacks(view: ObservedState) {
  const slice = provinceObservation(view);
  return [
    ...Object.entries(slice.orbits ?? {}).map(([id, stack]) => ({ kind: "orbit" as const, id, stack })),
    ...Object.entries(slice.driftStacks ?? {}).map(([key, stack]) => ({ kind: "drift" as const, id: stack.id ?? key, stack })),
  ];
}

interface PersonalRoster {
  readonly operativeIds: readonly string[];
  readonly transportIds: readonly string[];
  readonly operatives?: readonly ObservedOperative[];
}

export function personalOffMapRoster(view: ObservedState): PersonalRoster | undefined {
  const pending = provinceObservation(view).pendingOffMapRoster;
  const roster: PersonalRoster | undefined = pending?.[view.viewerRole];
  if (!roster) return undefined;
  const operatives = roster.operatives?.filter(o => o.role === view.viewerRole && roster.operativeIds.includes(o.id));
  return { ...roster, ...(operatives && { operatives }) };
}

export interface PersonalEntryOrder {
  readonly transportId: string;
  readonly pilotId: string;
  readonly passengerIds: readonly string[];
}

function passengerSeats(op: ObservedOperative | undefined, catalog: PublicCatalog): number {
  const profile = catalog.ruleset.corrections.possessionClassification;
  return 1 + (op?.ownedPossessionIds ?? []).filter(item => catalog.possessions
    .find(p => p.id === item)?.classificationByProfile[profile].countsAsPassenger).length;
}

export function autoPersonalOffMapManifest(view: ObservedState, catalog: PublicCatalog) {
  const roster = personalOffMapRoster(view);
  if (!roster) return null;
  const actors = new Map(roster.operatives?.map(o => [o.id, o]));
  const owners = new Set(roster.operatives?.filter(o => o.transportId).map(o => o.id));
  const orders: { transportId: string; pilotId: string; passengerIds: string[] }[] = [];
  const remaining: number[] = [];
  for (const transportId of roster.transportIds) {
    const ship = catalog.transports.find(t => t.id === transportId);
    if (!ship) continue;
    // ID-only setup projections use the same ownership precedence as the setup frame.
    const pilotId = roster.operatives?.find(o => o.transportId === transportId)?.id ??
      ship.ownerOperativeId ?? ship.exclusivePilotId ??
      roster.operativeIds.find(id => resolveCharacterDef(catalog, actors.get(id) ?? { id })?.signatureTransportId === transportId);
    if (!pilotId || !roster.operativeIds.includes(pilotId)) continue;
    const pilot = actors.get(pilotId);
    if (pilot && pilot.transportId !== transportId) continue;
    owners.add(pilotId);
    const capacity = ship.passengers - passengerSeats(pilot, catalog);
    if (capacity < 0 || pilot?.transportDamaged || pilot?.disabledThisPhase ||
        (resolveCharacterDef(catalog, pilot ?? { id: pilotId })?.navigation ?? 0) < 1) continue;
    orders.push({ transportId, pilotId, passengerIds: [] });
    remaining.push(capacity);
  }
  const passengers = roster.operativeIds.filter(id => !owners.has(id) && !actors.get(id)?.disabledThisPhase)
    .map(id => ({ id, seats: passengerSeats(actors.get(id), catalog) }))
    .sort((a, b) => a.seats - b.seats);
  // Maximize passenger count. Try the lightest group first, repacking only if
  // a greedy assignment fragments the remaining seats across ships.
  function pack(count: number): boolean {
    if (!count) return true;
    const passenger = passengers[count - 1]!;
    const tried = new Set<number>();
    for (const [i, seats] of remaining.entries()) {
      if (seats < passenger.seats || tried.has(seats)) continue;
      tried.add(seats);
      remaining[i] = seats - passenger.seats;
      if (pack(count - 1)) {
        orders[i]!.passengerIds.push(passenger.id);
        return true;
      }
      remaining[i] = seats;
    }
    return false;
  }
  let free = remaining.reduce((sum, n) => sum + n, 0);
  let count = 0;
  for (const p of passengers) {
    if (p.seats > free) break;
    free -= p.seats;
    count++;
  }
  while (count && !pack(count)) count--;
  return buildPersonalOffMapManifest(view, orders, catalog);
}

export function buildPersonalOffMapManifest(view: ObservedState, orders: readonly PersonalEntryOrder[],
  catalog?: PublicCatalog) {
  const roster = personalOffMapRoster(view);
  if (!roster) return null;
  const actors = new Set(roster.operativeIds);
  const ships = new Set(roster.transportIds);
  for (const order of orders) {
    if (catalog) {
      const transport = catalog.transports.find(t => t.id === order.transportId);
      const pilot = roster.operatives?.find(o => o.id === order.pilotId);
      const def = resolveCharacterDef(catalog, pilot ?? { id: order.pilotId });
      if (!transport || !def || def.navigation < 1 || (pilot && (pilot.transportDamaged ||
          pilot.transportId !== order.transportId))) return null;
      let seats = 0;
      for (const id of [order.pilotId, ...order.passengerIds]) {
        const op = roster.operatives?.find(o => o.id === id);
        if (op?.disabledThisPhase || (id !== order.pilotId && op?.transportId)) return null;
        seats += passengerSeats(op, catalog);
      }
      if (seats > transport.passengers) return null;
    }
    if (!ships.delete(order.transportId) || !actors.delete(order.pilotId) ||
        order.passengerIds.some(id => !actors.delete(id))) return null;
  }
  return {
    role: view.viewerRole, deploymentKind: "personal_off_map_manifest" as const, placements: [],
    personalEntryOrders: orders.map(o => ({ ...o, passengerIds: [...o.passengerIds] })),
  };
}
